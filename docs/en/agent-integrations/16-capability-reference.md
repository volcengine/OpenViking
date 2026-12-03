<a id="compare-agent-integration-capabilities"></a>

# Agent integration capabilities

This page describes what each OpenViking agent integration does once it is installed: which tools the agent can call, what happens automatically, and what is kept when the agent exits, compacts, or cannot reach the server.

On a shared-flow host such as Claude Code, Codex, or Cursor? Read the [baseline](#shared-baseline) and [how your host differs](#host-differences), and you are done. For installation, start with [Choose an agent integration](./01-overview.md).

<a id="integration-kinds"></a><a id="_1-3-grouping-by-form"></a>

## Three ways to integrate

**Shared-flow hosts.** One OpenViking flow handles recall, profiles, capture, commits, and offline delivery. Coding hosts include [Claude Code](./02-claude-code.md), [Codex and TraeCode CLI 2.0](./04-codex.md), [Cursor](./12-cursor.md), [TRAE and TRAE CN](./13-trae.md), [ZCode](./23-zcode.md), [Kimi Code](./24-kimicode.md), [CodeBuddy Code](./20-codebuddy.md), [Qoder CLI](./21-qoder.md), [GitHub Copilot](./22-copilot.md), [Antigravity](./25-antigravity.md), [OpenCode](./10-opencode.md), [DSH](./17-dsh.md), and [pi](./11-pi.md). [OpenClaw](./03-openclaw.md), the [Hermes catalog plugin](./05-hermes.md), and [magpie](#magpie) also run this flow, with their own installation, identity, and tool connections.

**Integrations with their own implementation.** [VikingBot](../guides/17-vikingbot.md), [LangChain / LangGraph](./07-langchain-langgraph.md), and the OpenViking gateway have separate implementations. Older Hermes releases with a bundled provider retain their old behavior; this page describes the current catalog plugin.

**Tools only.** [MCP clients](./06-mcp-clients.md), the [Agent Plugins package](./15-agent-plugins.md), and the [ov CLI](#ov-cli) let the model, or you, call OpenViking. There is no automatic recall or capture.

If you would rather install nothing, point your client at the [OpenViking gateway](../guides/15-gateway.md). The gateway recalls, saves, and compacts on the path of each model request, and works with any client that takes a base URL and an API key.

<a id="reading-guide"></a><a id="_1-capability-overview"></a><a id="_1-2-automatic-hook-surface-driven-by-the-harness"></a>

## At a glance

<a id="shared-baseline"></a><a id="what-runs-automatically"></a>

### The shared-flow baseline

Every shared-flow host works like this:

| When | What happens | Default |
|---|---|---|
| Session start | Inject session-start context: the user profile, a memory index, and the skill catalog; replay the offline queue | On |
| Every prompt | Recall relevant context (memories, resources, and skills) and give it to the model with the prompt | On; session-aware, no repeats within 5 messages |
| Every turn end | Capture the new turns into the OpenViking session | On |
| During the session | The server commits by its auto-commit policy | 100,000 pending tokens or 30 idle minutes |
| Before compaction | Capture and commit | On |
| After compaction or resume | Tell the model the full session is kept in OpenViking and can be searched with `session_history` | On |
| Session end | Capture and commit | On |
| A write fails | Keep it in a local offline queue and replay it at the next session start | Kept 7 days |
| A file tool touches `viking://` | Deny it and point to the OpenViking tools; shell commands only get a notice | On |
| Tools and skills | Server MCP tools; availability, installed skills, and configuration differ by host | See below |

Auto-commit during a session depends on the server version and one server setting; see [How server sessions and commits work](#how-server-sessions-and-commits-work).

<a id="host-differences"></a>

### Host differences

A blank cell means the same as the baseline. This table is generated from the host modules and their hook manifests (`node examples/memory-plugin-shared/host-table.mjs --deltas --lang en`).

<!-- host-deltas:start -->
| Host | Commit at session end | Commit before compaction | Profile injected | `session_history` | Peer | `viking://` guard |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code |  |  |  |  |  |  |
| Codex |  |  |  |  |  | none |
| Cursor | never runs |  |  |  |  | file reads only |
| TRAE | no end event | no, post-compaction event only |  | session required |  | no write guard |
| TRAE CN | no end event | no, post-compaction event only |  | session required |  | no write guard |
| Antigravity | no end event | no compaction event |  |  |  | no shell notice |
| ZCode | no end event | no compaction event |  |  |  | file reads only |
| Kimi Code |  |  | first prompt | session required |  | file reads only |
| CodeBuddy Code |  |  |  |  |  | no shell notice |
| Qoder CLI |  |  |  |  |  |  |
| GitHub Copilot |  |  |  | session required |  |  |
| OpenCode |  |  | first prompt |  |  | no write guard |
| DSH |  |  |  |  |  |  |
| pi |  |  |  |  |  |  |
| Magpie | no end event | no compaction event | first prompt | session required |  | none |
| OpenClaw |  |  | first prompt | session required | counterpart | none |
| Hermes |  |  | first prompt | session required | counterpart | none |
<!-- host-deltas:end -->

What the table cannot show:

- **Codex**: `SessionEnd` needs Codex 0.145 or later. **TraeCode CLI 2.0** runs the Codex host; a build without `SessionEnd` also has no session-end commit.
- **Cursor**: `sessionEnd` fires only as the window closes, when Cursor no longer runs hooks.
- **CodeBuddy Code**: headless `-p` runs do not fire `SessionEnd`.
- **GitHub Copilot**: under `--acp`, `sessionEnd` fires after every prompt, so every prompt commits.
- **OpenCode**: with the plugin's own MCP server turned off, `session_history` also needs the session.
- **OpenClaw** needs conversation-access permission for recall. Its tools require a sender and are unavailable in CLI backends.
- **Hermes** needs Node.js for automatic behavior; HTTP MCP tools work without it. Its server commit threshold defaults to 20,000 tokens.
- **magpie** has no session-end or compaction event. Tools are discovered at plugin load and need a reload after failed discovery.
- **Subagents** differ by host; see [Subagents](#subagents).

On hosts that do not commit at session end or before compaction, the server's idle commit is the safety net; see [What happens at exit](#what-happens-at-exit).

<a id="other-integrations-at-a-glance"></a>

### Integrations that do not run the shared flow

| Integration | Tools | Recall | Session-start context | Commits | Host compaction |
|---|---|---|---|---|---|
| [OpenViking gateway](../guides/15-gateway.md) | Server MCP tools, named `openviking_<tool>` | Every new message | Soul and profile | 100,000 tokens or 30 idle minutes | The gateway writes a summary |
| [LangChain / LangGraph](./07-langchain-langgraph.md) | 12 `viking_*` tools by default | Middleware, before every model call | None | By `CommitPolicy`; none by default | Not applicable |
| [MCP clients, Agent Plugins](#other-integrations) | Server MCP tools | None | None | Only `remember` | Not applicable |
| [ov CLI](#ov-cli) | No agent; every operation is a command | None | None | `ov session commit` | Not applicable |

## Two kinds of capability

**Agent-callable tools** are tools the model decides to call, such as `search`, `read`, or `remember`. Nothing happens until the model calls one. A plain MCP connection gives you only these.

**Automatic lifecycle behavior** runs from host events without the model asking: recall before a prompt reaches the model, profile and skill context at session start, capture of each turn into an OpenViking session, and commits. Hooks, plugins, and native extensions provide it.

Long-term memories are extracted from a session only after a **commit**. Captured messages that have not been committed stay in the server session until a later commit turns them into memories. [Capture and commits](#capture-and-commits) explains when commits happen and what an exit can leave behind.

<a id="_1-1-active-tool-surface-agentic-calls"></a><a id="_2-shared-capability-core"></a>

## Tools the agent can call

<a id="_2-1-server-side-mcp-tool-surface"></a>

### Server MCP tools

Every MCP-based integration exposes server-defined tools and keeps no catalog of its own. Most coding hosts use a local proxy that reads `~/.openviking/ovcli.conf`; OpenClaw resolves an HTTP connection per requester, Hermes uses its profile's HTTP MCP configuration, and magpie bridges the server catalog into Magpie tools at load time. A server upgrade can add tools without a plugin release; reconnect or reload the client to see them. The current server has 28 tools. Parameters are in [MCP tools and protocol](../guides/06-mcp-integration.md#available-mcp-tools).

| Group | Tools |
|---|---|
| Search and browse | `find`, `search`, `rule_search`, `read`, `download`, `list`, `tree`, `grep`, `glob` |
| Session history | `session_history` |
| Write | `remember`, `write`, `edit`, `add_resource`, `add_skill` |
| Delete | `forget` |
| Privacy settings | `privacy_tree`, `privacy_resolve`, `privacy_upsert` |
| External MCP tools | `find_mcp_tools`, `invoke_mcp_tool` |
| Watched resources | `list_watches`, `cancel_watch` (not yet available on the commercial edition) |
| Accounts and access control | `list_users`, `list_groups`, `get_acl`, `set_acl` |
| Status | `health` |

Behavior to know before relying on a tool:

- **`remember`** creates a one-shot session named `mcp-store-<id>`, adds the messages, and commits it at once. It is the only MCP tool that commits. It returns as soon as the commit is accepted, with the `task_id` of the background extraction; extraction then decides which memories to create or update. No MCP tool commits the agent's current conversation; that is the job of the automatic hooks.
- **`find` and `search`**: `find` is a fast search without session context. `search` can take a `session_id` and run intent analysis (`retrieval.enable_intent`, on by default). `find` with `context_type="skill"` returns one hit per skill package, pointing at its `SKILL.md`, from both the user's and the account's skills.
- **`session_history`** finds and reads raw conversation in saved sessions. The session-history note sent after a compaction points to it.
- **`privacy_*`** view and save private fields such as API keys and tokens. `privacy_tree` returns only <code v-pre>{{ov_privacy:…}}</code> references, never plaintext; use `privacy_resolve` when the real value is needed.
- **`find_mcp_tools` and `invoke_mcp_tool`** search and call external MCP tools registered in OpenViking. An upstream tool can have side effects outside OpenViking, so calls are not retried.
- **`write` and `edit`** can write only under `viking://resources`, `viking://user`, and `viking://agent`. A new file must end in `.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, or `.ts`. The user's `skills/`, `peers/`, `privacy/`, and `sessions/` directories are read-only. A write under `viking://agent/skills` is accepted but skips skill installation, so use `add_skill` for skills.
- **`add_resource` with a local path** returns a signed upload URL (valid for 600 seconds by default). The model must upload the file to it, for example with a shell command; ingestion then starts on its own. Remote URLs are ingested directly.
- **`forget`** deletes whatever URI it is given, non-recursively by default. It does not check whether the URI is a memory, resource, or skill. See [Write and delete limits](#write-and-delete-limits).
- **Schemas** are flattened at server start so that clients accepting only the OpenAPI 3.0 subset, such as Gemini, can load them. Validation still follows the original signatures; `read`, for example, also accepts a single string. Every client receives the same schema.
- **Identity** is resolved the same way as for REST requests. See [Authentication](../guides/04-authentication.md).

<a id="agent-callable-tools"></a>

### Tools by integration

| Integration | Tools the agent can call |
|---|---|
| Shared-flow hosts | Server MCP tools, in the host's own MCP namespace |
| OpenCode | Named `openviking_<tool>` |
| DSH | Named `mcp__openviking__<tool>` |
| pi | Named `openviking_<tool>`, registered after the MCP handshake succeeds |
| GitHub Copilot | Named `openviking-<tool>` |
| Qoder CLI | Loaded lazily through `mcp_call` |
| [OpenClaw](#openclaw-tools) | Server tools named `openviking__<tool>`; requester with sender required, no CLI backend |
| [Hermes](#hermes-tools) | Server tools named `mcp__openviking__<tool>` after setup writes the MCP connection |
| [magpie](#magpie) | Server tools bridged at plugin load; prefix depends on the installation |
| OpenViking gateway | Server MCP tools, named `openviking_<tool>`, run by the gateway |
| MCP clients, Agent Plugins | Server MCP tools |
| ov CLI | Every operation is an explicit command; no agent involved |

A few details worth knowing:

- **DSH** runs one MCP proxy per DSH profile. Tool calls therefore carry a process-level actor peer, and `remember` is not tied to the DSH session. Recall, capture, and commits still resolve a peer per session.
- **pi** registers the tools only when the session is not bypassed and the `/mcp` handshake returns a tool list. If the handshake fails, that session has no OpenViking tools, but recall, sync, and takeover continue, and a later turn retries the handshake. `mcpEnabled: false` turns the bridge off. A root API key is refused on `/mcp` with 403, so a credential chain that ends at `ov.conf`'s `server.root_api_key` produces a session without tools.
- **Codex** passes its MCP server only the environment variables listed in `.mcp.json` `env_vars`.

### Rule search across agents

Rule search is a read-only check the model calls before an action or response that may be subject to constraints. Pass `task_context` with the user goal, the planned action, and the relevant facts; `rule_probability_threshold` defaults to `0.65`. Results keep each Rule whole. The caller still evaluates each Rule's `applies_when`, `exception`, and `content` and complies with every Rule that applies. A failed or unavailable check does not mean no Rules apply.

| Integration | Registered tool |
|---|---|
| Shared-flow hosts (except those listed below), Agent Plugins, other MCP clients | Server `rule_search`, in the host's MCP namespace |
| DSH / Desktop | `mcp__openviking__rule_search` |
| OpenCode, pi, VikingBot | `openviking_rule_search` |
| VikingBot through MCP | `mcp_<server_name>_rule_search` |
| Microsoft Agent Framework through MCP | Dynamically discovered `rule_search`, with an optional configured prefix |
| OpenClaw | `openviking__rule_search` |
| Hermes catalog plugin | `mcp__openviking__rule_search` |
| Open WebUI | `ov_rule_search` |
| LangChain / LangGraph | `viking_rule_search` |
| Magpie | Server `rule_search` with Magpie's installation-dependent prefix |

Upgrade the server to a build that advertises `rule_search`, then reconnect MCP clients. The shared `openviking-rule-search` skill ships with coding-host plugins, OpenClaw, and Agent Plugins; hosts without a bundled skill still discover the tool. Host tool permissions still apply. Rule search is an on-demand tool, not an automatic per-turn check.

Hermes catalog installs are pinned to a commit and need the catalog pin updated to receive the new plugin; the older bundled provider keeps its original tools.

### OpenClaw tools

OpenClaw 2026.8.1 or later connects directly to `/mcp`; tools use the `openviking__` prefix. The plugin no longer registers its old native tools or archive/debug tools. Use `openviking__session_history` for saved conversations and the host's `tools.deny` or `mcp.servers.openviking.toolFilter` to control the catalog.

The connection resolver needs a requester with a sender ID. Sender-less runs and CLI backends have no tools. In `sender` mode the tools carry that sender's peer; in `assistant` and `none` modes they carry none. See [OpenClaw migration](./03-openclaw.md#upgrade-notes).

### Hermes tools

The Hermes catalog plugin uses `mcp_servers.openviking` in the active profile's `config.yaml`. Run `hermes memory setup openviking` after upgrading to create it. Tools use `mcp__openviking__<tool>`, including the server's write and delete tools, and are available across platforms, cron jobs, and subagents. HTTP MCP does not require Node.js; automatic recall and capture do. Tool calls carry the configured agent peer, independently of the current sender used for actor-scoped recall. See [Hermes migration](./05-hermes.md#upgrade-notes).

<a id="_3-5-type-boundaries-for-writes-and-deletes"></a><a id="_3-5-1-write-boundary"></a><a id="_3-5-2-delete-boundary"></a>

### Write and delete limits

The server applies the same checks to every delete, whichever tool or command sends it:

- The caller needs manage permission on the URI, and a user whose own deletion is in progress is refused.
- `viking://` and `viking://user` cannot be deleted. Deleting `viking://resources`, `viking://agent`, or a whole user root such as `viking://user/<id>` requires the ROOT role. Non-root callers cannot write to the `viking://temp` root.
- URIs hidden by the caller's actor-peer view are refused.

These checks protect namespaces, not content types. Restrictions by type come from the client:

| Entry point | Can delete | Client-side limits |
|---|---|---|
| MCP `forget` (every MCP integration, shared-flow hosts included) | Any URI it is given | Non-recursive unless `recursive=true`; no type or score check |
| `ov rm` | Any URI | No confirmation; `-r` deletes recursively |
| `ov tui`, `d` key | Any URI except roots and scope directories | Asks for confirmation |
| LangChain `viking_forget` | Any URI | Not offered by default |
| Open WebUI | Nothing | No delete tool |

- **OpenClaw and Hermes** now use server MCP `forget`. Their old client restrictions to particular context files or high-scoring search results no longer apply; host tool permissions and server access checks apply.
- **LangChain `viking_forget`**: offered only with `profile="admin"` or `allow_forget=True`; the model controls `recursive`.

Create, install, or replace skills with MCP `add_skill`, `ov add-skill`, or `POST /api/v1/skills`; `add_resource` refuses skill URIs. Remove a skill with `ov skills remove` or `DELETE /api/v1/skills/{name}`. MCP `forget` and `ov rm` can delete a skill directory, but leave its privacy configuration behind. See [Skills](../api/04-skills.md).

<a id="_3-dimensions-in-detail"></a><a id="_3-2-automatic-recall-and-injection"></a>

## Automatic recall and session-start context

<a id="_3-2-1-mechanism-foundation-one-shared-pipeline-two-server-side-paths"></a>

### How recall reaches the server

Shared-flow hosts try up to three requests in order. For counterpart hosts (OpenClaw and Hermes), an actor-scoped recall never falls back to a broader query: any failed scoped request, including 400, 422, 404, server errors, and timeouts, returns no context.

1. **Context search.** `POST /api/v1/search/search` with `mode: "context"`, `purpose: "coding"`, and the session ID. Budgets, quotas, query expansion, and digest options are sent only when you configure them; otherwise the server defaults apply, including a 1,600-token injection budget (`max_tokens`).
2. **Legacy recall.** If context search is unavailable, the plugin can fall back to `/api/v1/search/recall`. A context request rejected with HTTP `400` or `422` ends recall for that turn. Codex and Claude Code show the server error as a hook warning; other hosts write it to stderr.
3. **Plain find.** As a last resort the plugin runs `find` on `viking://~/memories` and `viking://~/skills`, ranks the results locally, and fills its own token budget. `recallTokenBudget`, `recallMaxContentChars`, and `recallPreferAbstract` apply only at this step.

The shared flow's default context search returns context from stored facts, resources, and skills; resources are summaries, and the model reads full content when needed. This also applies to OpenClaw, Hermes, and magpie. The retired Hermes `recall_resources` switch no longer changes this scope. The gateway searches the same categories by default.

The server handles a session ID in two ways:

- **Context mode** (context search and legacy recall) expands the query from the conversation and keeps a per-session ledger of injected memories. Expansion needs `retrieval.enable_intent` (on by default), a session that already has messages, and either an archive overview or current messages. The original query stays first, followed by up to three planned queries.
- **List mode** (the default when `mode` is omitted) lets intent analysis replace the query and skips the context injection ledger. Explicit MCP search calls follow their arguments; automatic shared-flow recall uses context mode.

Cross-turn deduplication (`dedup_turns`):

- The server default in context mode is **0**, which disables it. The shared flow sends 5 (`recallDedupTurns`). A direct API caller must send `dedup_turns` itself; a session ID alone does not turn deduplication on.
- The window counts messages, not conversation rounds. When both user and assistant messages are captured, 5 covers about two rounds.
- With automatic capture off and recall on, the message count never moves, so a memory already injected stays suppressed for the rest of the session. Set `OPENVIKING_RECALL_DEDUP_TURNS=0` to turn deduplication off.
- OpenClaw now uses the shared flow from `before_prompt_build`, with the same cross-turn deduplication. It caches the accepted block for retries of that prompt. Counterpart hosts include the current peer in recall cache and duplicate-prompt keys, so identical prompts from different senders are queried separately.

<a id="_3-2-2-decision-matrix"></a>

### Recall by integration

The table shows the default path; turning on [recall digests](#recall-digest) changes the request. The query is the user's prompt, minus the blocks the integration injected earlier. The shared flow also applies `recallQueryFilters` and `minQueryLength`, and a prompt event delivered twice (the same event ID, or the same text within 500 ms) is answered once.

| Integration | Runs on | Where the context goes |
|---|---|---|
| Shared-flow hosts | Every prompt | The host prompt hook's extra context (such as `additionalContext`), wrapped in `<openviking-context>` |
| Antigravity | The first model call of each user turn; later calls in a tool loop and reactive wakeups skip it | A `systemMessage` step, which stays in the conversation |
| OpenCode | Once per prompt | Stored in message metadata and reused at each model step, without a new request |
| DSH | Every `agent/pre-step` | Appended as a user message |
| pi | Every `context` event | Prepended to the last real user message, so this turn's prompt gets this turn's memories |
| OpenClaw | `before_prompt_build`, once per prompt | `<openviking-context>` via `prependContext`, reused when that prompt is rebuilt |
| Hermes | `prefetch` | Shared `<openviking-context>` returned to Hermes for the current request |
| magpie | `onRequest`, for an eligible new user turn | Context is attached to the user message and replayed at the same position on later requests |
| OpenViking gateway | Every new user message | Appended to the end of that message |

<a id="_3-2-3-profile-opening-injection"></a>

### Session-start context

Shared-flow hosts inject one `<openviking-context>` block at session start. It holds the user profile (`viking://user/<space>/memories/profile.md`), an index of the `preferences/` and `entities/` memories, and an `<available-skills>` catalog. When the session has an actor peer, the same files under `viking://user/<space>/peers/<peer>/memories/` are added: the profile, preferences, and entities have no message range, so extraction writes the user's own facts to the user root even in a peer session. The user root comes first; the peer profile is a second `<user-profile>` element without the lines it shares with the user profile, and both roots share one budget:

```text
<openviking-context source="session-start">
<user-profile uri="viking://user/default/memories/profile.md">...</user-profile>
<available-memories>...</available-memories>
<available-skills>
  OpenViking skills (stored in OpenViking, not local files). Before following one, read <dir>/<name>/SKILL.md with the OpenViking read tool.
  viking://user/default/skills/
    - pr-review — Review a pull request against the team checklist.
  viking://agent/skills/
    - deploy-runbook — Shared deployment runbook for the payments service.
</available-skills>
</openviking-context>
```

Hosts whose start event cannot deliver context (Kimi Code, OpenCode, OpenClaw, Hermes, and magpie) inject it with the first prompt. After compaction drops it, the next prompt sends it again. For counterpart hosts, the user-root context is shared and each peer's profile is added on that peer's first appearance; the set of injected peers resets after compaction. Profile and recall requests run concurrently. pi adds its profile to the system prompt; the gateway puts the soul (`soul.md`) and profile at the start of a new conversation.

Budgets and limits:

- `profileTokenBudget` (default 10,000 tokens) covers the profiles and the memory index. The profiles get half: the user profile first, the peer profile what is left, or a one-line pointer to its URI when less than 200 tokens remain. The two roots split the index budget. An oversized profile keeps its first 8 lines and its end; an oversized listing ends with `... +N more`. Token estimates count CJK characters as 1.5 tokens and other text as four characters per token.
- `skillCatalogTokenBudget` (default 1,200 tokens, `OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET`) is a separate budget for the skill catalog. `skillCatalog` (`OPENVIKING_SKILL_CATALOG`) or a budget of 0 turns the catalog off.
- The catalog comes from one `GET /api/v1/skills` request. The user's own skills come first, and an account skill with the same name as a user skill is left out. Each description is cut to about 40 tokens. If descriptions do not fit, the catalog lists names only; if names do not fit, it ends with `... +N more`, or shrinks to a one-line count. Servers without that endpoint get no catalog.
- `sessionStartMaxBytes` caps the whole block in UTF-8 bytes: 9,500 for Claude Code and Codex, whose hosts move hook output above about 10,000 characters into a file and show only a preview; 20,000 for ZCode, which drops output above 32 KB; no cap elsewhere. Above the cap, the memory index is dropped first, then the skill catalog.

On a resume, an unchanged profile is not sent again. With `resumeArchiveInject` (off by default), a compaction or a resume also adds the session's latest archive overview to the block, taking up to half of `sessionStartMaxBytes`. After a compaction or a resume, the session-history note (`sessionHistoryPointer`, on by default) tells the model that OpenViking holds the full session and how to look things up in it; the first event whose answer reaches the model delivers it.

<a id="_3-2-4-timeout-and-budget-chain"></a>

### Timeouts and budgets

The server stops query expansion after 5 seconds (`retrieval.recall_intent_timeout_s`) and digest rewriting after 30 seconds (`retrieval.recall_rewrite_timeout_s`). With expansion on, the shared flow raises its context-request timeout to at least 15 seconds, and to at least 45 seconds when a digest is requested, so the client waits for every server stage. To change these values, see [Tune recall latency](./19-recall-tuning.md#request-timeout).

All requests of one host event share one deadline. It is set per event in the host's `host.mjs` (`budgets`) to fit inside the host's hook timeout, so the request timeouts cannot add up past it. The prompt event's budget is 20 seconds for Claude Code, 125 seconds for Codex (it includes the local compressor), 25 seconds for pi, and 17 seconds for every other hook host.

OpenClaw maps its recall timeout to the flow's prompt budget. Hermes retains its 4-second recall setting and limits each Node.js event process to less than the host's 8-second prefetch deadline. magpie fits prompt work into its gateway hook budget (1 second by default), with a 100 ms minimum per request. These hosts do not use the old OpenClaw/Hermes 4,000-character injection caps.

<a id="_3-2-5-recall-digest"></a>

### Recall digest

A recall digest asks a model to rewrite recall results into a short list of cited points before they reach the agent.

**On the server.** Context search accepts `rewrite` (`false`, `true`, or `"auto"`; default `false`) and `rewrite_max_bullets` (default 6, range 1–20). The server uses the `query_planner` model; with `rewrite=true` and no `query_planner`, it falls back to the main `vlm`, while `"auto"` runs only when `query_planner` is configured. The digest starts with `OpenViking memory digest:` and has one `- ` bullet per point. Each bullet is at most 500 characters and must cite a `viking://` URI from the results; bullets without a valid citation are dropped. If the model finds nothing relevant, the server returns `stats.rewrite="no_relevant"` and an empty block, and that turn is not recorded in the deduplication ledger. After 30 seconds the server returns the unrewritten block.

**In the plugins.** `OPENVIKING_RECALL_COMPRESS`, or `recallCompress` in the shared settings, picks the mode. `recallRewrite` is still accepted as an alias.

| Mode | Behavior |
| --- | --- |
| `off` | No digest |
| `server` | Send `rewrite: true` and prefer the server digest |
| `client` | Use a local compressor; Claude Code and Codex only |
| `auto` | Claude Code and Codex use a local compressor when one is available and otherwise send `rewrite: "auto"`. Other integrations send `rewrite: "auto"` |

Every integration defaults to `off`. Shared-flow hosts, including OpenClaw, the Hermes catalog plugin, and magpie, support server digests when the server supports context-search rewriting and the host budget permits it. The old bundled Hermes provider does not. Legacy `1` and `0` mean `auto` and `off`. A `no_relevant` result cancels injection rather than falling back to the raw block.

Local compressors, used by `client` and `auto`:

- **Claude Code** checks for `claude` with `claude --version` (cached for 7 days) and runs `claude -p --model sonnet --effort low --strict-mcp-config`. The subprocess timeout defaults to 110 seconds (`recallCompressTimeoutMs`), but the prompt hook's budget can end it sooner. Inputs under 1,500 characters are not compressed. Cited URIs are matched back to real result URIs by edit distance, and bullets that cannot be matched are dropped. On failure the plugin injects locally formatted results, or the rendered block.
- **Codex** picks a model from `~/.codex/models_cache.json` (`gpt-5.3-codex-spark` first, then `gpt-5.6-luna` with low effort; cached for 7 days) and runs `codex exec` in a read-only, ephemeral sandbox with a 110-second default timeout. One runtime failure disables local compression until the next `SessionStart`. Output is capped at 4,000 characters; failures fall back as for Claude Code.
- **DSH** runs one model call through the prompting agent's own LLM service.

These settings apply to automatic recall only. An explicit MCP `search` call uses the arguments the model passes. See also [Tune recall latency](./19-recall-tuning.md).

<a id="_3-2-6-injection-backflow-protection"></a>

### Keeping injected context out of capture

Injected context uses fixed tags such as `<openviking-context>`; shared capture removes these blocks before saving a turn. It also removes digest blocks, metadata fences, and timestamp prefixes. OpenClaw additionally cleans its sender envelopes and compactor messages. Hermes now captures its own tool calls and results as other shared-flow hosts do; its old read-tool filter has been removed.

<a id="_3-3-session-and-commit-lifecycle"></a>

## Capture and commits

<a id="_2-3-server-side-session-and-commit-semantics"></a><a id="_3-3-1-mechanism-foundations"></a>

### How server sessions and commits work

- **Sessions are created implicitly.** The server creates a session when it receives the first message for it, or on the first context-mode recall with that session ID.
- **A commit has two phases.** `POST /api/v1/sessions/{id}/commit` returns after phase 1 archives the messages. Its response includes a `task_id` for phase 2, memory extraction, which runs in the background. A successful commit response does not mean extraction has finished.
- **`keep_recent_count`** controls how many recent messages remain live after a commit. The server and shared flow default to 0, including OpenClaw, Hermes, and magpie. pi takeover sends the message count of its last 3 user turns. OpenClaw's former retention settings are retired.
- **Auto-commit policies.** A session can carry an auto-commit policy: a pending-token threshold the server checks on every message write and when the policy is set, and an idle timeout. A policy is set through `POST /api/v1/sessions`, `PATCH /api/v1/sessions/{id}/config`, the SDK, `ov session new --auto-commit-policy-json` and `ov session config set`, or for every new session through `server.user_config_defaults.auto_commit_policy`. Policies need OpenViking server 0.4.13 or later, and setting one on an existing session needs 0.4.14. The shared flow sets its policy after the session's first write, so on a server older than 0.4.14 a session is committed only at a compaction or a session end. The idle timeout also needs `memory.session_auto_commit.enabled=true` on the server: it defaults to `false`, and while it is off the idle scanner does not start. The OpenViking managed service on Volcengine has it on by default.
- **Writes are batched.** The shared flow sends up to 100 messages per `POST /messages/batch`, matching the server limit, and falls back to one message at a time when the batch endpoint returns 404 or 405.
- **Large tool output is stored separately.** The server moves tool output above 20,000 characters into a separate record and leaves a `tool_output_ref`. The plugins raise their own limit (`captureToolMaxChars`) to 1,000,000 only as a safety net.

<a id="_3-3-2-regular-commit-triggers"></a>

### When each integration commits

The shared flow's rules:

- **Turn end** captures the turns the host's transcript holds past the session's cursor. The cursor moves only past messages the server accepted or the offline queue took.
- **During a session** the server commits. After the session's first write, the plugin sets the session's [auto-commit policy](#how-server-sessions-and-commits-work) once: `commitTokenThreshold` pending tokens (default 100,000) and `commitIdleSeconds` idle seconds (default 1,800; 0 for none, and values under 300 count as 300). The plugin never checks a threshold itself.
- **Before a compaction** the plugin captures and commits, unless `autoCommitOnCompact` is `false`. When the host may still be writing the last assistant message, that message waits for the next capture.
- **At session end** the plugin captures and commits.
- **At session start** the plugin replays the offline queue, unless capture is off.

Which hosts lack a session-end or pre-compaction commit is in [Host differences](#host-differences). Other details:

| Integration | Details |
|---|---|
| Claude Code | `SubagentStop` captures and commits the subagent's own session. `PreCompact` always runs inside the hook, because the host rewrites the transcript right after |
| Codex, TraeCode CLI 2.0 | `SessionEnd` always runs in a detached worker; Codex gives it 1 second by default and 3 seconds at most. `PreCompact` runs inside the hook |
| Kimi Code | `Interrupt`, which Kimi Code fires instead of `Stop` after a cancelled turn, captures and commits like `SessionEnd`, inside the hook with a 2-second budget |
| GitHub Copilot | Copilot writes each turn to its transcript a moment after `agentStop`: in the interactive TUI the detached capture still finds it; in a headless `-p` run the reply goes out with the `sessionEnd` capture |
| pi | `/viking commit` commits at once. With takeover on, takeover owns the commits: the plugin sets no server policy, and takeover commits at its own token threshold |
| OpenClaw | Server session policy during the conversation; `before_compaction`, reset, and `session_end` commit. OpenClaw owns compaction. |
| Hermes catalog plugin | Server policy with a 20,000-token default; commits before compression and on session end. Reset, branch, and resume end the old session. Non-main contexts skip automatic writes. |
| magpie | Server token and idle policy only; no session-end event and no per-turn commit. Short conversations require idle commits to be enabled on the server. |
| OpenViking gateway | Commits at 100,000 pending tokens, keeping the last 10 messages, and after 30 idle minutes. Commits can also be left to the server |
| ov CLI | `ov session commit`; `ov add-memory` creates, fills, and commits its own session |

<a id="_3-3-3-shutdown-method-×-harness-outcome-matrix"></a>

### What happens at exit

On a host with a session-end event, a normal exit captures what is left and commits. Hosts with an entry under "Commit at session end" in [Host differences](#host-differences), and Codex before 0.145, do not commit the last stretch of a session: messages already captured stay in the server session until the server's [idle commit](#how-server-sessions-and-commits-work) or a later commit of the same session. The plugin already sends the idle time with the policy, so no client setting is needed.

No integration commits after `kill -9` or a crash; the idle commit is the only fallback. Host-specific exit behavior:

| Integration | At exit |
|---|---|
| Claude Code | `SessionEnd` hands the commit to a detached worker in its own process group, which SIGHUP does not stop |
| Codex | A double Ctrl+C quits cleanly and fires `SessionEnd`; a single one does not |
| Qoder CLI | `SessionEnd` fires on `/exit` and at the end of a headless `-p` run |
| GitHub Copilot | `sessionEnd` fires on `/exit` and at the end of a headless `-p` run; a session that closes before its first prompt gets none |
| OpenCode | Session deletion commits |
| DSH | `session/dispose` gives each session one commit within a 3-second budget. A second Ctrl+C force-quits without it. Closing a browser tab in the web form does not tear down |
| pi | `session_shutdown` commits within a 3-second budget, unless takeover is on |
| OpenClaw | `session_end` captures and commits; compaction is handled through its separate events |
| Hermes catalog plugin | The session-end callback captures and commits through the shared flow |
| magpie | No end event; captured messages wait for the server policy |
| LangChain, Open WebUI, Agent Plugins, MCP clients | No session hooks. The `DELETE /mcp` an MCP proxy sends on exit only closes the protocol session. LangChain relies on the caller's `close()` |

<a id="_3-3-4-pending-queue-offline-compensation-comparison"></a>

### Offline retries

| Integration | When a write fails |
|---|---|
| Shared-flow hosts | On-disk queue, replayed at session start, kept 7 days |
| OpenClaw | Plugin-specific offline queue; `commitTurn` asks the host to retry if a turn is neither sent nor durably queued |
| Hermes catalog plugin | Profile-specific queue under `$HERMES_HOME/openviking/`; old pending-commit markers are recovered for one migration version |
| magpie | Own offline queue; a later request catches up a missing response or work left by a restart |
| OpenViking gateway | No retries; if saving a finished turn fails, the next turn end catches up |
| LangChain | A failed commit is retried on the next record, in memory only. A partial write raises `OpenVikingPartialWriteError` with counts that let the caller retry the remaining messages |
| Log ingestion | SQLite cursor store; after a crash, checks the server's message count |

The shared flow's offline queue:

- Coding hosts default to `~/.openviking/pending`. OpenClaw, Hermes, and magpie use their own state and queue directories, including separate recall caches. Each session start replays up to 50 entries (2 for Kimi Code), with up to 3 attempts per entry; a failed entry stops replay to preserve order. A capture first replays its own session's queued entries and queues the new turn behind them only if they cannot be sent yet.
- Delivery is **at least once**. If the server accepts a write but its acknowledgement is lost, retrying can duplicate a message. Stable `turn_id` metadata does not provide server-side idempotency.
- Network errors, 408, 429, 5xx, and a 2xx that is not the server's answer (such as a gateway's login page) are queued; other 4xx responses are not, and content the server refused is not sent again.
- A write refused for its credentials, or one that could not be queued, stays for the next capture.

<a id="_3-3-5-subagent-session-comparison"></a>

### Subagents

| Integration | Subagent handling |
|---|---|
| Claude Code | Each subagent gets its own session, `cc-<id>__subagent-<agent_id>`. `SubagentStop` sends its transcript and commits |
| OpenCode | Subagents get `oc-<parent>__subagent-<child>` sessions |
| DSH | A subagent's events go to a child session of its own |
| Other coding hosts | Subagents are not captured; GitHub Copilot also does not inject recall into them |
| Hermes catalog plugin | Cron, subagent, and flush contexts can recall and use configured MCP tools, including writes; automatic capture, commits, and native context mirroring are skipped |
| OpenClaw | Separate session IDs retain separate flow state, subject to `bypassSessionPatterns`; runs without a sender have no MCP tools |
| Log ingestion | The Claude Code adapter skips sidechain and meta records, so subagent conversations are not imported |

`skipSubagentSessions` turns subagent capture off where it exists.

<a id="_3-4-compaction-takeover"></a><a id="_3-4-1-decision-matrix"></a>

## Host compaction

When the host shortens context, the shared flow captures and commits first and leaves the summary to the host; missing events are listed in [Host differences](#host-differences). After compaction it points the model to `session_history` and reinjects profile context when needed. OpenClaw and Hermes use this behavior. pi can still replace its host summary through optional takeover, and the gateway writes its own summary.

| Integration | Difference |
|---|---|
| pi | With takeover on, commits and waits for the archive overview, which replaces pi's summary; on failure pi compacts as usual |
| OpenClaw | Native host compaction; shared-flow commit before it, profile reinjection afterward |
| Hermes catalog plugin | Commits before compression; a compressed session starts with the resume marker |
| OpenViking gateway | When a conversation reaches 90% of the model's context window, the same model writes a summary that replaces the older part, for any client |

<a id="_3-4-2-pi-takeover"></a>

### pi takeover

- **What it changes.** pi's own history is not modified. The extension rewrites the messages sent in each `context` event: everything before a boundary becomes one synthetic user message, `[OpenViking Session Context]`, holding the archive overview cut to 3,000 tokens. Its timestamp is just before the first kept message, so the provider request stays stable and prompt caching keeps working.
- **When it runs.** On token pressure, not on pi's compaction event: about 30,000 tokens with the last 3 user turns kept. The commit sends the exact message count of those 3 turns as `keep_recent_count`.
- **Where the summary comes from.** The overview of the archive that commit produced, polled up to 15 times at 2-second intervals. The boundary is stored in pi's branch as an `ov-takeover` entry, so it survives a restart.
- **When it falls back.** On a fingerprint mismatch, a history shorter than the boundary, or a missing overview, pi gets its full history. If the overview stays empty, the boundary does not move and the pending count resets until it builds up again.
- **pi's own compaction.** When takeover succeeds, `session_before_compact` returns the OpenViking summary to pi. Without a `firstKeptEntryId`, pi runs its default compaction.

<a id="_3-4-3-openclaw-contextengine"></a>

### OpenClaw context engine

The plugin keeps its context-engine slot for reliable turn delivery. `assemble()` passes through OpenClaw's messages, and `compact()` delegates to the host. Recall runs only through `before_prompt_build`, which requires conversation-access permission. `commitTurn` acknowledges a sent or durably queued turn and throws otherwise so OpenClaw can retry. Standalone runners can still use `afterTurn`.

`contextManagementMode=openviking` is accepted for migration, but runs in native mode with a notice. Read saved conversations with `openviking__session_history`. The plugin no longer replaces history or polls for an archive summary.

<a id="_3-4-4-pi-vs-openclaw-takeover"></a>

### pi takeover and OpenClaw

pi retains its optional archive-based takeover. OpenClaw delegates history and compaction to its host; its context-engine registration supplies reliable capture, not context takeover.

<a id="_3-6-degradation-and-fault-tolerance"></a><a id="_3-6-1-decision-matrix"></a>

## When the server is unavailable

Recall errors are handled so the host can continue without injected memories. A request can still hold up a prompt until it finishes or reaches its deadline; recovering from an error does not mean there is no wait.

| Integration | Server unreachable | Waiting |
|---|---|---|
| Shared-flow hosts | Nothing injected; captures go to the offline queue | Up to the event's budget |
| OpenClaw | Recall returns no context; retryable writes enter its offline queue | Event budget; host retries unacknowledged `commitTurn` delivery |
| Hermes catalog plugin | Recall returns no context; retryable writes enter its profile queue | Event process ends before the host's 8-second prefetch deadline |
| magpie | Model traffic continues; failed tool discovery gives no tools until reload | Prompt work fits within the gateway hook budget |
| OpenViking gateway | Requests are forwarded as usual, just without memories | Recall waits up to 2 seconds |
| ov CLI | Most commands exit with status 1; `ov status` in table mode and `ov health` exit 0 even when unhealthy | Not applicable |

In the shared flow:

- The flow reports errors without stopping model traffic. OpenClaw converts unsuccessful capture into a `commitTurn` error so the host retries delivery. Recall does not perform a preliminary health check.
- Recall waits for its request, up to the event's budget; a server without context search is remembered, and later requests go straight to the fallback.
- A plugin that was installed but never set up (no `ovcli.conf`, no `ov.conf`, and no server in the environment) does nothing.

<a id="_3-6-2-common-timeouts"></a>

### Shared timeouts and locks

The shared HTTP timeout defaults to 15 seconds with a 1-second minimum; a host can lower that minimum, as magpie does to 100 ms. The overall event deadline still applies. A per-session lock orders events; capture reports failure when it cannot acquire the lock. MCP proxy requests time out after 15 seconds, and exit-time `DELETE /mcp` after 2 seconds. The server runs MCP statelessly. OpenClaw and Hermes use host-managed HTTP MCP connections instead of a separate stdio proxy.

<a id="_3-1-integration-forms-installation-and-configuration"></a><a id="_3-1-1-decision-matrix"></a>

## Installation, sessions, and settings

The session ID prefix tells you which integration wrote a session on the server.

| Integration | Installed with | Session ID | Settings read from |
|---|---|---|---|
| Coding shared-flow hosts | The [unified installer](#unified-installer) | `<prefix><session id>`; prefixes below | Shared settings, `plugin.<host>` |
| Claude Code | Also the plugin marketplace | Subagents `cc-<id>__subagent-<agent_id>` | |
| Codex, TraeCode CLI 2.0 | Also `codex plugin marketplace add`; TraeCode CLI uses `--harness trae-cli` | TraeCode CLI same as Codex | |
| OpenCode | Also npm (`@openviking/opencode-plugin`) or source | Subagents `oc-<parent>__subagent-<child>` | |
| DSH | Also `dsh plugin add @openviking/dsh-memory-plugin` or Desktop's Plugins page | | Then the Cordis patch |
| OpenClaw | ClawHub, npm installer, or offline bundle; then `openclaw openviking setup` | The session UUID, or a SHA-256 of the session key | `openclaw.json` and a few environment variables |
| Hermes catalog plugin | `hermes plugins install openviking --enable`, then `hermes memory setup openviking` | Hermes's own session ID, unchanged | Profile `.env`, linked `ovcli.conf`, and `config.yaml` |
| magpie | Magpie plugin installation | `magpie-<scope>`; existing server sessions retained | Magpie plugin configuration |
| OpenViking gateway | No client install: change the base URL and API key | One session per conversation the gateway detects | Context settings in Studio |
| ov CLI | npm, `uv tool install`, cargo, or GitHub Releases | Not managed | `ovcli.conf` profiles |

Session prefixes: `cc-` Claude Code, `cx-` Codex and TraeCode CLI, `cu-` Cursor, `tr-` TRAE, `trcn-` TRAE CN, `zc-` ZCode, `kc-` Kimi Code, `cb-` CodeBuddy Code, `qd-` Qoder CLI, `cp-` GitHub Copilot, `ag-` Antigravity, `oc-` OpenCode, `dsh-` DSH, `pi-` pi.

"Shared settings" means the layered plugin settings in [Settings and workspace files](#settings-and-workspace-files).

<a id="_3-1-2-unified-installer"></a>

### Unified installer

The installer (`examples/memory-plugin-shared/install.sh` on macOS and Linux, `install.ps1` on Windows) installs the coding shared-flow hosts: Claude Code, Codex, TraeCode CLI 2.0, Cursor, TRAE, TRAE CN, ZCode, Kimi Code, CodeBuddy Code, Qoder CLI, GitHub Copilot, Antigravity, OpenCode, pi, and DSH. It can also install the ov CLI. OpenClaw, Hermes, and magpie retain their own channels.

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# With options:
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

```powershell [Windows PowerShell (Beta)]
irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1 | iex
# With options:
& ([scriptblock]::Create((irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1))) --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

:::

Things worth knowing:

- Without `--harness`, it shows a multi-select menu. The setup helpers bundled with each plugin pass `--harness` for you. When piped from `curl`, it reads answers from `/dev/tty`.
- It downloads from the documentation site, or uses the local checkout when run from one.
- Hook and MCP entries carry an `OPENVIKING_INTEGRATION_ID` marker, so a rerun replaces its own entries and leaves other tools' entries alone. Each changed file is backed up to `.bak` and replaced atomically with mode `0600`.
- The credential step writes `~/.openviking/ovcli.conf` for a local server, OpenViking Service, or a custom URL. Existing values are shown, with the API key masked, before you choose to keep or change them.
- `--uninstall` covers Cursor, TRAE, TRAE CN, ZCode, Kimi Code, CodeBuddy Code, Qoder CLI, GitHub Copilot, and Antigravity. Remove the others through the host's own plugin manager; the installer prints the command at the end.
- Node.js 18 or later is required.

On Windows (Beta) the installer takes the same options and sets up the same agents as on macOS and Linux. It works in the PowerShell that ships with Windows and needs no WSL, Git for Windows, or administrator rights. A few things differ:

- `~` on these pages means `%USERPROFILE%`, so the connection is saved in `%USERPROFILE%\.openviking\ovcli.conf`. In a PowerShell command, type `$HOME` where a page writes `~`, for example `node $HOME/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs`.
- Windows files have no `0600` mode: the files the installer writes keep your user profile's permissions, which shut out other users.
- It needs Node.js 22 or later. When Node.js is missing or older, it offers to install the current LTS: for your user, under `%LOCALAPPDATA%\OpenViking\node`. With `--yes`, or without a terminal, it does so only when you add `--install-node`. After it installs Node.js, close and reopen your terminals and editors before you restart your agents, so they can find `node`.
- The plain `irm ... | iex` form takes no options. Set them as environment variables first instead: `OPENVIKING_YES=1`, `OPENVIKING_HARNESS`, `OPENVIKING_URL`, `OPENVIKING_API_KEY`, `OPENVIKING_LANG`, `OPENVIKING_INSTALL_NODE=1`.
- If an agent is open and holds its plugin files, the installer says so; quit that agent and run the installer again.
- On Windows on Arm it skips the ov CLI, which has no build there yet. The agents work without it.

<a id="_3-1-3-credential-systems"></a>

### Credential sources

Credential sources remain host-specific even when lifecycle behavior uses the shared flow. Check the integration's configuration when diagnosing a connection.

| Used by | Server URL | API key | Identity | Auth header |
|---|---|---|---|---|
| Coding shared-flow hosts, Agent Plugins | `OPENVIKING_URL`, then `OPENVIKING_BASE_URL` | `OPENVIKING_BEARER_TOKEN`, then `OPENVIKING_API_KEY` | `OPENVIKING_ACCOUNT`, `OPENVIKING_USER`, `OPENVIKING_PEER_ID` | Shared Bearer headers |
| OpenClaw | `openclaw.json`, `OPENVIKING_BASE_URL`, `OPENVIKING_URL` | Configured key, `OPENVIKING_API_KEY`, or SecretRef | Account/user configuration; peer from the host event or requester | Shared header builder for flow and MCP |
| Hermes | `OPENVIKING_ENDPOINT` or linked configuration | `OPENVIKING_API_KEY` or linked configuration; MCP uses profile `.env` references | Account/user in trusted mode; configured agent for MCP, sender for actor-scoped recall | Wizard writes HTTP MCP headers |
| magpie | Plugin configuration | API key or configured authorization | Configured identity and extra headers | Configured LDAP/OIDC authorization takes precedence over API key |
| ov CLI | `ovcli.conf` | `ovcli.conf` | `--account`, `--user`, `--actor-peer-id` | `X-API-Key`; Basic or Bearer depending on `auth_mode`. A key with two or more dots is also sent as Bearer |

For coding hosts using the shared configuration loader:

- `OPENVIKING_CREDENTIAL_SOURCE` (`env`, `cli`, or `auto`, default `auto`) chooses where credentials come from. In `auto`, any credential variable in the environment wins; only when none is set and `ovcli.conf` has credentials does the plugin use that file instead. `env` reads no file and defaults the URL to `http://127.0.0.1:1933`.
- Hooks and the MCP proxy resolve the connection with the same function and never read the working directory, so a proxy started from the plugin directory reaches the same server with the same identity as the hooks.
- `X-OpenViking-Account` and `X-OpenViking-User` are sent only in trusted mode. With an API key, the server reads the identity from the key.

The full resolution order is in [Client configuration](../configuration/02-client.md#connection-and-authentication) and the [plugin development guide](./18-plugin-development.md#_4-2-credentials-are-not-ordinary-workspace-settings).

<a id="_3-1-4-configuration-layers"></a>

### Settings and workspace files

Coding hosts read behavior settings from, highest first: `OPENVIKING_*` environment variables, the per-machine workspace registry, `.openviking/config.local.json` and `.openviking/config.json`, `ovcli.conf` `plugin.<harness>`, `ovcli.conf` `plugin`, and the legacy harness section of `ov.conf`. Workspace files cannot set credentials. See [Plugin settings](../configuration/02-client.md#plugin-settings).

OpenClaw keeps `openclaw.json` and its own environment variables; it does not read `ovcli.conf` plugin settings or workspace layers. Hermes keeps its profile configuration and passes an explicit connection to the flow with no workspace directory. magpie retains its own configuration. Their state, queue, and cache directories are separate from coding-host defaults.

**Workspace peer.** Coding hosts, and magpie when a usable client directory is available, resolve a peer from the repository's normalized `origin` URL. Explicit configured peers take precedence; a missing directory produces no inferred peer. See [Workspace peer](../configuration/02-client.md#workspace-peer).

**Counterpart peer.** OpenClaw and Hermes take identities from the conversation, never from the plugin's working directory. Capture uses each message's peer; actor-scoped recall uses the current requester. OpenClaw defaults to `sender`, including the owner, with assistant/tool messages untagged; different channel sender IDs remain separate. `assistant` mode uses an agent peer for recall/capture but not tools. Hermes tags platform users as `<platform>.<sender>` and assistants with the configured agent peer; CLI turns have none. `recall_scope: peer` means actor-scoped recall, while `shared` or an unset scope means all peers. Peers organize context within one authenticated user and are not an authorization boundary.

Settings that apply only to some integrations:

- `OPENVIKING_WRITE_PATH_ASYNC`: hosts whose writes can finish in the background, that is, those marked "yes" under "Writes may detach" in the [Host event reference](#host-events).
- `OPENVIKING_RECALL_COMPRESS=client`: Claude Code and Codex. `server` and `auto` work for every integration listed under [Recall digest](#recall-digest).
- `OPENVIKING_SEAL_SECRETS` (`sealSecrets`): Claude Code and pi; see [seal secrets for Claude Code](./02-claude-code.md#seal-secrets) and [for pi](./11-pi.md#seal-secrets).
- The extra-scope recall settings (`OPENVIKING_RECALL_EXTRA_SCOPE_URI`, `OPENVIKING_RECALL_EXTRA_SCOPE_LIMIT`, `OPENVIKING_RECALL_EXTRA_SCOPE_MIN_SCORE`): every integration built on the shared plugin code, plus the Hermes external plugin; see [Tune recall latency](./19-recall-tuning.md#recall-from-an-extra-scope).
- Workspace and `ovcli.conf` plugin layers apply to coding hosts. OpenClaw, Hermes, and magpie map their own settings to the flow; shared lifecycle behavior does not make every shared environment variable a supported host setting.

<a id="_3-7-additional-ux-comparison"></a>

## Other host features

| Integration | Skills shipped | Extras |
|---|---|---|
| Coding shared-flow hosts | 5: `openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, `ov-memory-doctor` | Host-supported `viking://` guard; `ov-memory-doctor` check |
| Claude Code | Same | Status line; `/openviking-memory:ov` shows server status, identity, and where injected context came from; setup wizard; local recall compressor; [seal secrets](./02-claude-code.md#seal-secrets) (`sealSecrets`) |
| Codex, TraeCode CLI 2.0 | Same | Setup wizard; local recall compressor |
| Cursor | Same, plus an always-on rule | |
| Antigravity | Same, each also invocable as `/<name>` | |
| OpenCode, DSH | Same; not when the plugin's own MCP server is off | |
| pi | Same; not when `mcpEnabled` is `false` | Status line; `/viking`, `/viking commit`; [seal secrets](./11-pi.md#seal-secrets) (`sealSecrets`) |
| OpenClaw | Plugin skills updated for server MCP names | Setup and status commands; use `debug` logs instead of removed recall-trace and query-config features |
| Hermes catalog plugin | No bundled skill catalog on disk; server catalog is available to the flow | Setup wizard, native context mirror, Quick Local, `hermes memory status` |
| magpie | Tools discovered from the server | Position-preserving replay; Magpie Library controls tools per agent |
| ov CLI | None | The CLI itself; `ov config` |

The `viking://` guard: a file tool whose path is a `viking://` URI is denied with a hint to use the OpenViking tools; a shell command that contains such a URI runs as usual, with a notice attached. What each host checks is in the "`viking://` guard" column of [Host differences](#host-differences).

<a id="_4-harness-profile-cards"></a>

## Notes by integration

Coding hook hosts ship from `examples/agent-hook-plugin/`, sharing a hook entry, MCP proxy, and skills. In-process hosts, OpenClaw, Hermes, and magpie connect their events to the same flow with their own packaging. Host limits are in [Host differences](#host-differences).

<a id="claude-code"></a><a id="codex"></a><a id="codex-and-traecode-cli-2-0"></a><a id="trae-cli-traecode-cli-2-0"></a><a id="cursor"></a><a id="trae-and-trae-cn"></a><a id="trae-trae-cn-ide-editions"></a><a id="zcode"></a><a id="kimi-code"></a><a id="kimicode"></a><a id="codebuddy-code"></a><a id="qoder-cli"></a><a id="github-copilot"></a><a id="antigravity"></a><a id="opencode"></a><a id="dsh"></a><a id="dsh-deepseek-harness"></a><a id="pi"></a><a id="pi-pi-coding-agent-extension"></a>

| Host | Installed as |
|---|---|
| [Claude Code](./02-claude-code.md) | Marketplace plugin |
| [Codex and TraeCode CLI 2.0](./04-codex.md) | Marketplace plugin |
| [Cursor](./12-cursor.md) | Hook and MCP configuration, plus an always-on rule |
| [TRAE and TRAE CN](./13-trae.md) | Hook and MCP configuration |
| [ZCode](./23-zcode.md) | Merged into `~/.zcode/cli/config.json` |
| [Kimi Code](./24-kimicode.md) | Kimi Code managed plugin |
| [CodeBuddy Code](./20-codebuddy.md) | Local marketplace plugin |
| [Qoder CLI](./21-qoder.md) | Local marketplace plugin |
| [GitHub Copilot](./22-copilot.md) | Hook and MCP configuration in `$COPILOT_HOME` |
| [Antigravity](./25-antigravity.md) | One plugin for the desktop app and the `agy` CLI |
| [OpenCode](./10-opencode.md) | npm plugin, inside the OpenCode process |
| [DSH](./17-dsh.md) | In-process Cordis plugin |
| [pi](./11-pi.md) | Native extension |

The following integrations retain host-specific installation and identity behavior.

### OpenClaw

[OpenClaw Plugin](./03-openclaw.md) requires OpenClaw 2026.8.1 or later. Its context-engine slot provides reliable delivery while native OpenClaw owns history and compaction. Shared-flow recall needs the conversation-access grant written by setup.

Server MCP tools use `openviking__<tool>` and need a sender; CLI backends and sender-less runs have none. `peer_role` defaults to `sender`, including for the owner. Cross-channel sender IDs remain separate. In `assistant` mode, tools carry no agent peer.

Session IDs remain stable. Writes use a separate offline queue and at-least-once delivery, so a lost acknowledgement can cause a duplicate. The [upgrade notes](./03-openclaw.md#upgrade-notes) list retired tool controls, managed-context mode, commit-retention settings, trace/query-config features, and client-local upload packaging.

<a id="hermes-nous-research"></a>

### Hermes

[Hermes Agent](./05-hermes.md) uses the catalog plugin in [`examples/hermes-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/hermes-plugin). Its Python provider handles setup, callbacks, and native context mirroring; Node.js runs the shared flow for each event. HTTP MCP tools do not depend on Node.js.

After upgrading to 3.0, rerun `hermes memory setup openviking`, including for Quick Local, to create `mcp_servers.openviking`. Until then tools are unavailable and the plugin injects a setup notice. Tool names change from `viking_*` to `mcp__openviking__*`; the server supplies the entire catalog, including writes for cron and subagent contexts. Automatic writes in those contexts remain off.

Quick Local retains its server management. Startup-time writes can queue for a later session; tools may need `/reload-mcp` after the server becomes ready, and a changed local port requires setup again. The plugin preserves native context mirroring and recovers old pending-commit markers for one version. The [migration guide](./05-hermes.md#upgrade-notes) covers retired recall controls, the changed unset `recall_scope`, and local-upload removal.

Older Hermes releases with a bundled provider load that copy first. When Hermes removes it, it attempts to install the catalog plugin for existing OpenViking profiles. This page's shared-flow behavior does not describe the old bundled copy.

### magpie

The [magpie plugin](https://github.com/volcengine/OpenViking/tree/main/examples/magpie-memory-plugin) runs shared-flow recall and capture in Magpie's model request path. It preserves its position ledger so earlier context is replayed unchanged. Workspace peers come from the client directory when available; tools have no client directory and use only an explicitly configured peer.

- Tools are **on by default**, discovered through server MCP at plugin load. `status` and `ls` become `health` and `list`; schemas and additional write tools come from the server. Discovery failure leaves hooks working but no tools until plugin reload.
- The plugin no longer commits every turn. It sets the server token/idle policy; short conversations require `memory.session_auto_commit.enabled=true`, which defaults to false on self-hosted servers.
- Delivery is at least once, so lost acknowledgements may produce duplicates. Existing capture cursors are adopted; old pending snapshots are removed on takeover. A conversation that never receives another request can lose its last pending turn. The recall ledger format is retained.
- Native-plugin context blocks or `nativeAgents` cause the plugin to stop recall and capture for the session. OpenViking MCP tools alone do not. Magpie does not expose request headers, so `X-OpenViking-Plugin` is unavailable as a signal.
- Tools are fixed at load time and cannot be hidden per agent by this plugin. When an agent also has its own OpenViking plugin or MCP connection, turn off the duplicate tools for that agent in **Magpie Library**. Before a native plugin emits its first context block, both integrations can capture the same turns. See [Gateway and plugin coexistence](../guides/15-gateway.md#when-both-are-in-use).

<a id="_5-ov-cli-command-reference"></a><a id="_5-1-command-tree"></a><a id="_5-2-global-options-and-unique-mechanisms"></a><a id="_5-3-capabilities-only-the-cli-has"></a>

### ov CLI

[Install and use the CLI](../getting-started/05-cli-setup.md). `ov` is a Rust client for the REST API. It has no host events, automatic recall, or compaction handling; every action is a command you or a script runs. Run `ov --help` for the command list, and see [CLI output format](../api/01-overview.md#cli-output-format) for JSON output.

What the CLI offers that the plugins do not: multiple `ovcli.conf` profiles, account and user administration (`ov admin`), root operations with `--sudo`, privacy policy management (`ov privacy`), snapshots, backup and restore, export and import, `ov reindex`, local root-key generation (`ov system crypto init-key`), the `ov tui` file browser, and session auto-commit policies (`ov session new --auto-commit-policy-json`, `ov session config set`). Server operations among these are also available through the HTTP API and SDK.

Behavior that matters in scripts:

- `ov rm` deletes without confirmation; `-r` deletes recursively.
- `ov health` exits 0 even when the server reports unhealthy, and `ov status` in table mode always exits 0.
- While `echo_command` is on, which is the default, `find`, `search`, `ls`, `tree`, `grep`, and `glob` print a `cmd: …` line to standard output before the result, even with `-o json`.
- Most commands print `{"ok": true, "result": …}` or `{"ok": false, "error": …}` in compact JSON mode; the `ov config` commands print `{"status": "ok", "result": …}`.
- A display language must be configured before commands run; in a non-interactive shell without one, the CLI exits with status 2.
- `ov doctor` exists only in the Python package installed with `uv tool install openviking`, where it checks the server's `ov.conf`. The npm and cargo binaries do not include it.

<a id="_6-custom-agent-integration-guide"></a><a id="_6-1-integration-path-×-capabilities-you-get"></a>

## Build your own integration

If your agent is not listed above, pick the least work that gives you the behavior you need:

| Approach | Effort | Tools for the agent | Automatic recall and capture | Commits |
|---|---|---|---|---|
| [OpenViking gateway](../guides/15-gateway.md) | Minutes | Server MCP tools, run by the gateway | Done by the gateway | Done by the gateway |
| [Connect over MCP](#connect-over-mcp) | Minutes | Server MCP tools | None; the model calls tools itself | Only `remember`, in its own session |
| [Agent Plugins package](./15-agent-plugins.md) | Minutes | Server MCP tools, plus skills that teach the model to use them | None | Only `remember` |
| [HTTP API, SDK, or LangChain](#call-the-http-api-or-sdk) | Hours | Whatever you call | You build it, or use the LangChain middleware | You decide |
| [Add a shared-flow host](#reuse-the-shared-plugin-code) | Days | Server MCP tools through the proxy | The whole [baseline](#shared-baseline) | Depends on the host events you connect |

<a id="_6-2-path-1-direct-mcp-connection-recommended-starting-point"></a>

### Connect over MCP

Clients that support Streamable HTTP can connect to the server's `/mcp` endpoint. This example uses the common `mcpServers` format; fields for other clients are in [MCP clients](./06-mcp-clients.md).

```json
{
  "mcpServers": {
    "openviking": {
      "url": "http://127.0.0.1:1933/mcp",
      "headers": {
        "Authorization": "Bearer <api_key>"
      }
    }
  }
}
```

Use a user or admin API key; the server reads the account and user from it. `X-OpenViking-Account` and `X-OpenViking-User` apply only in trusted identity mode and cannot override a normal key. Add `X-OpenViking-Actor-Peer` when you need workspace peer context; see [Authentication](../guides/04-authentication.md). Clients that support only stdio can use the [Agent Plugins proxy](./15-agent-plugins.md). A direct MCP connection has no automatic recall, capture, or commits.

<a id="_6-3-path-2-programmatic-integration"></a>

### Call the HTTP API or SDK

- **REST.** Recall with `POST /api/v1/search/search`; query expansion and deduplication need `mode: "context"`, a `session_id`, and `dedup_turns` (see [How recall reaches the server](#how-recall-reaches-the-server)), and `rewrite` requests a [recall digest](#recall-digest). Write with `POST /api/v1/sessions/{id}/messages/batch` (up to 100 messages; creates the session), commit with `POST /api/v1/sessions/{id}/commit`, and read with `GET /api/v1/content/read`. See [Sessions](../api/05-sessions.md) and [Retrieval](../api/06-retrieval.md). For server-side auto-commit, see [How server sessions and commits work](#how-server-sessions-and-commits-work).
- **LangChain and LangGraph** (`pip install langchain-openviking`). `OpenVikingContextMiddleware` injects recall into `<openviking_context>` before model calls and captures and commits after the agent runs, following `CommitPolicy` (default `never`). Read-only calls are retried once; writes are never retried. A partial write raises `OpenVikingPartialWriteError` with the counts needed to retry the rest. See [LangChain and LangGraph](./07-langchain-langgraph.md).
- **Open WebUI.** `python -m openviking_openwebui` starts a separate OpenAPI tool server with no delete tool and no hooks. See [Other integrations](#other-integrations).

<a id="_6-4-path-3-reuse-a-reference-implementation-for-automatic-hooks"></a><a id="_2-2-the-memory-plugin-shared-layer"></a>

### Reuse the shared plugin code

For automatic recall, capture, commits, and offline retries, reuse the existing code instead of writing it again:

- **`examples/agent-hook-plugin/`** (Node.js) holds the shared library in `lib/` and the flow every host runs in `lib/flow/`: recall with its fallbacks, session-start context, capture, commits, the offline queue, the MCP proxy, session IDs, and credentials. A host is a directory under `hosts/` whose `host.mjs` maps the host's events to the flow's stages and decodes its payloads and transcript; an in-process plugin passes its events to the same flow with `runStage`. A new host inherits the whole baseline and only declares its own events and limits.
- **The Agent Plugins package** (`agent-plugins/`) is a portable `plugin.json`, `skills/`, and `mcp.json` with a stdio-to-HTTP proxy and no hooks. Its `plugin.test.mjs` checks conformance with the Agent Plugins specification and can serve as a lint baseline for your own package.

The [plugin development guide](./18-plugin-development.md) covers module ownership, configuration, generated copies, installers, and tests. Whatever you build, keep three rules so it behaves like the existing integrations:

1. Use context-mode recall with a session ID and `dedup_turns`, so the server can expand queries and deduplicate across turns.
2. Do not let the adapter's own timeout cut the deadline the shared code computes.
3. Commit at shutdown, or give sessions a [server auto-commit policy](#how-server-sessions-and-commits-work) with an idle timeout. Otherwise a conversation tail stays uncommitted until something else triggers a commit. Then check exit events and completed writes in the real host.

<a id="_7-appendix-non-coding-integrations-at-a-glance"></a>

## Other integrations

| Integration | What it is | Tools | Sessions and commits | Failure handling | Active when |
|---|---|---|---|---|---|
| [Open WebUI](./08-community-plugins.md#open-webui-tool-server) | Standalone OpenAPI tool server | 8: `ov_search`, `ov_rule_search`, `ov_recall_memories`, `ov_add_memory`, `ov_list_memories`, `ov_read_resource`, `ov_add_resource`, `ov_session_status`; no delete | No sessions | No retries or cached failures. Its `/health` echoes its configuration and does not contact OpenViking | You start the process |
| [LangChain and LangGraph](./07-langchain-langgraph.md) | Python SDK adapters: retriever, tools, store, middleware, recorder | 12 tools from `create_openviking_tools()`; `viking_forget` is not in the default agent profile | Session and thread IDs come from the caller; `CommitPolicy` defaults to `never` | Reads retried once, writes never; partial writes raise a structured error | You construct it |
| [Agent Plugins](./15-agent-plugins.md) | Portable package with a stdio-to-HTTP MCP proxy | Server MCP tools; no hooks, skills tell the model when to call them | Only `remember` | The proxy retries once after 401 or 403 with fresh credentials, and once after 400 or 404 with a new MCP session | The client loads it |
| [MCP clients](./06-mcp-clients.md) | Direct connection to `/mcp` | Server MCP tools | Only `remember` | Up to the client | Always available on the server |
| [Log ingestion](./09-log-ingestion.md) | `openviking-server ingest`, run on the machine with the logs | None; import only | Session ID `{prefix}__{harness}__{id}`; commits at 6,000 pending tokens or 5 seconds idle, `keep_recent_count` 0 | Cursor store, single-instance lock, and a check of the server's message count after a crash | Off by default |
| [OpenViking Helper](./14-openviking-helper.md) | Closed-source desktop app | Not covered here | Not covered here | Not covered here | Not covered here |

Log ingestion needs both `ingest.enabled` and each adapter's `enabled`. The adapters are Claude Code, Codex, Hermes, OpenCode, OpenClaw, and Cursor.

<a id="host-events"></a>

## Host event reference

When you debug or build a host, you need to know which host event starts each stage. This table is generated from the host modules (`node examples/memory-plugin-shared/host-table.mjs --lang en`).

<!-- host-table:start -->
| Host | Session start | Prompt | Turn end | Before compaction | Session end | Tool call | Peer | Writes may detach |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-code | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd`, `SubagentStop` | `PreToolUse` | workspace | yes |
| codex | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd` | — | workspace | yes |
| cursor | `sessionStart` | `beforeSubmitPrompt` | `stop` | `preCompact` | `sessionEnd` | `beforeReadFile` | workspace | no |
| trae | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (after compaction) | — | `PreToolUse` | workspace | no |
| trae-cn | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (after compaction) | — | `PreToolUse` | workspace | no |
| antigravity | `session-start` | `pre-invocation` | `stop` | — | — | `PreToolUse` | workspace | yes |
| zcode | `session-start` | `user-prompt-submit` | `stop` | — | — | `PreToolUse` | workspace | yes |
| kimicode | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end`, `interrupt` | `PreToolUse` | workspace | yes |
| codebuddy | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | workspace | yes |
| qoder | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | workspace | yes |
| copilot | `sessionStart` | `userPromptSubmitted` | `agentStop` | `preCompact` | `sessionEnd` | `preToolUse` | workspace | yes |
| opencode | `session.created` | `prompt` | `execution.ended` | `compaction` | `session.deleted` | `execute.before` | workspace | in-process |
| dsh | `agent/created` | `agent/pre-step` | `session/event` | `compaction/start` | `session/dispose` | `tools/pre-execute` | workspace | in-process |
| pi | `session_start`, `session_compact` | `context` | `turn_end` | `session_before_compact` | `session_shutdown`, `viking_commit` | `tool_call` | workspace | in-process |
| magpie | `open` | `prompt` | `reply` | — | — | — | workspace | in-process |
| openclaw | `session_start` | `before_prompt_build` | `commitTurn`, `afterTurn` | `before_compaction` | `before_reset`, `session_end` | — | counterpart | in-process |
| hermes | `start` | `prompt` | `turnEnd` | `compactSoon` | `end` | — | counterpart | no |
<!-- host-table:end -->

- The "Tool call" column is the event that actually runs the `viking://` guard.
- "Writes may detach" means the turn-end, compaction, and session-end writes can answer the host first and finish in a detached process (`writePathAsync`, on by default). Claude Code and Codex always run `PreCompact` inside the hook; Codex always detaches `SessionEnd`. "In-process" means the plugin runs inside the agent's process, so writes do not go through a hook.

## Source notes

This page was checked against these locations. They help when you need to confirm a limitation for your version.

- Server MCP tools: `openviking/server/mcp_endpoint.py`, where the `@mcp.tool` registrations are the authoritative list.
- Write and delete checks: `openviking/storage/content_write.py` and `openviking/storage/viking_fs/_access.py`.
- Server auto-commit: `openviking_cli/utils/config/memory_config.py` and `openviking/session/auto_commit_policy.py`.
- Plugin settings and defaults: `examples/agent-hook-plugin/lib/config-schema.mjs`.
- The flow every shared-flow host runs: `examples/agent-hook-plugin/lib/flow/`, with the host contract in `host.d.mts`.
- Hosts: `examples/agent-hook-plugin/hosts/<host>/host.mjs` and its hook manifest for the hook hosts, and `host.mjs` in `examples/opencode-plugin/`, `examples/dsh-memory-plugin/`, and `examples/pi-coding-agent-extension/`. The [host differences](#host-differences) and [host event reference](#host-events) tables are generated from them by `examples/memory-plugin-shared/host-table.mjs`.
- pi takeover: `examples/pi-coding-agent-extension/lib/takeover-core.mjs`.
- OpenClaw: `examples/openclaw-plugin/context-engine.ts`, its host adapter, and `mcp-connection.ts`.
- Hermes: `examples/hermes-plugin/__init__.py`, `_flow.py`, `node/`, and the setup wizard.
- magpie: `examples/magpie-memory-plugin/host.mjs`, `decode.mjs`, and the MCP tool bridge.
- OpenViking gateway: `openviking_gateway/`; user documentation in [OpenViking gateway](../guides/15-gateway.md).

## See also

- [Choose an agent integration](./01-overview.md)
- [OpenViking gateway](../guides/15-gateway.md)
- [Tune recall latency](./19-recall-tuning.md)
- [Develop and maintain an agent plugin](./18-plugin-development.md)
- [MCP clients](./06-mcp-clients.md)
- [MCP tools and protocol](../guides/06-mcp-integration.md)
- [Client configuration](../configuration/02-client.md)
- [Retrieval API](../api/06-retrieval.md)
- [Sessions API](../api/05-sessions.md)
- [Authentication](../guides/04-authentication.md)
