<a id="compare-agent-integration-capabilities"></a>

# Agent integration capabilities

This page summarizes what each OpenViking integration does once installed: agent-callable tools, automatic lifecycle behavior, compaction, exit commits, offline retries, and configuration layers. On a shared-flow host (Claude Code, Codex, Cursor, and peers), the [baseline](#shared-baseline) and [host differences](#host-differences) cover most behavior; for installation, see [Choose an agent integration](./01-overview.md).

<a id="integration-kinds"></a><a id="_1-3-grouping-by-form"></a>

## Three ways to integrate

- **Shared-flow hosts**: One OpenViking flow handles recall, session-start context, capture, commits, and offline retries. Coding hosts are [Claude Code](./02-claude-code.md), [Codex and TraeCode CLI 2.0](./04-codex.md), [Cursor](./12-cursor.md), [TRAE and TRAE CN](./13-trae.md), [ZCode](./23-zcode.md), [Kimi Code](./24-kimicode.md), [CodeBuddy Code](./20-codebuddy.md), [Qoder CLI](./21-qoder.md), [GitHub Copilot](./22-copilot.md), [Antigravity](./25-antigravity.md), [OpenCode](./10-opencode.md), [DSH](./17-dsh.md), and [pi](./11-pi.md); [OpenClaw](./03-openclaw.md), the [Hermes catalog plugin](./05-hermes.md), and [magpie](#magpie) run the same flow with their own installation, identity, and tool plumbing.
- **Custom implementations**: [VikingBot](../guides/17-vikingbot.md), [LangChain / LangGraph](./07-langchain-langgraph.md), and the [OpenViking gateway](../guides/15-gateway.md) use separate implementations. Point any base-URL + API-key client at the gateway for zero-install recall, capture, and compaction. Legacy bundled Hermes providers retain old behavior; this page covers the catalog plugin.
- **Tools only**: [MCP clients](./06-mcp-clients.md), [Agent Plugins](./15-agent-plugins.md), and [ov CLI](#ov-cli) expose explicit operations without automatic recall or capture.

<a id="two-kinds-of-capability"></a>**Agent-callable tools** run only when called; **automatic lifecycle behavior** runs from host events. Long-term memories are extracted only after a **commit**—captured messages remain in the server session until committed.

<a id="reading-guide"></a><a id="_1-capability-overview"></a><a id="_1-2-automatic-hook-surface-driven-by-the-harness"></a>

## At a glance

<a id="shared-baseline"></a><a id="what-runs-automatically"></a>

### The shared-flow baseline

| When | What happens | Default |
|---|---|---|
| Session start | Inject user profile, memory index, and skill catalog; replay offline queue | On |
| Every prompt | Recall memories, resources, and skills and pass them to the model | On; session-aware, 5-turn dedup |
| Every turn end | Capture new turns into the OpenViking session | On |
| During session | Server commits by auto-commit policy (needs server config; see [commits](#how-server-sessions-and-commits-work)) | 100,000 pending tokens or 30 idle min |
| Before compaction | Capture and commit | On |
| After compaction / resume | Tell the model the full session is searchable via `session_history` | On |
| Session end | Capture and commit | On |
| Write fails | Persist to local offline queue and replay at next session start | Kept 7 days |
| File tool touches `viking://` | Deny with hint to use OpenViking tools; shell commands get a notice | On |
| Tools and skills | Server MCP tools; namespace, bundled skills, and config vary by host | See below |

<a id="host-differences"></a>

### Host differences

Blank cells match the baseline. Generated from host modules and manifests (`node examples/memory-plugin-shared/host-table.mjs --deltas --lang en`).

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

Nuances beyond the matrix (hosts without session-end or pre-compaction commits rely on server idle commits; see [What happens at exit](#what-happens-at-exit)):

- **Codex / TraeCode CLI 2.0**: `SessionEnd` requires Codex 0.145+; TraeCode CLI 2.0 shares the Codex host.
- **Cursor / CodeBuddy / Copilot**: Cursor `sessionEnd` fires only after hooks stop on window close; CodeBuddy headless `-p` omits `SessionEnd`; Copilot `--acp` fires `sessionEnd` (and commits) after every prompt.
- **OpenCode / OpenClaw / Hermes / magpie**: Disabling OpenCode's MCP server makes `session_history` require a session; OpenClaw needs conversation-access permission for recall and a sender for tools (none in CLI backends); Hermes needs Node.js for automatic behavior (not HTTP MCP) and defaults to a 20,000-token commit threshold; magpie discovers tools at load time (reload after failures). See [Subagents](#subagents) for subagent differences and [Other integrations](#other-integrations) for non-shared-flow clients.

<a id="_1-1-active-tool-surface-agentic-calls"></a><a id="_2-shared-capability-core"></a><a id="_2-1-server-side-mcp-tool-surface"></a>

## Tools the agent can call

### Server MCP tools

All MCP-based integrations expose the server's live 28-tool catalog (no client-side list; reconnect or reload after server upgrades). Most coding hosts use a local stdio-to-HTTP proxy reading `~/.openviking/ovcli.conf`; OpenClaw resolves HTTP per requester, Hermes uses profile HTTP MCP config, and magpie bridges tools at load time. Parameters: [MCP tools and protocol](../guides/06-mcp-integration.md#available-mcp-tools).

| Group | Tools |
|---|---|
| Search & browse | `find`, `search`, `rule_search`, `read`, `download`, `list`, `tree`, `grep`, `glob` |
| Session & status | `session_history`, `health` |
| Write & delete | `remember`, `write`, `edit`, `add_resource`, `add_skill`, `forget` |
| Privacy & external MCP | `privacy_tree`, `privacy_resolve`, `privacy_upsert`, `find_mcp_tools`, `invoke_mcp_tool` |
| Watches & ACL | `list_watches`, `cancel_watch` (not yet on commercial edition), `list_users`, `list_groups`, `get_acl`, `set_acl` |

- **`remember`** is the only MCP tool that commits: it creates a one-shot `mcp-store-<id>` session, adds messages, commits immediately, and returns the background extraction `task_id` (current conversations commit via hooks).
- **`find`, `search`, `session_history`**: `find` runs fast stateless search (`context_type="skill"` returns one hit per `SKILL.md` across user and account skills); `search` supports `session_id` and intent analysis (`retrieval.enable_intent`, on by default); `session_history` searches and reads raw saved conversations.
- **`rule_search`**: On-demand read-only check (never automatic per turn). Pass `task_context` (goal, planned action, facts); `rule_probability_threshold` defaults to `0.65`. Returns whole Rules so the caller evaluates `applies_when`, `exception`, and `content`; failures do not mean no Rules apply. Coding plugins, OpenClaw, and Agent Plugins bundle the `openviking-rule-search` skill; Hermes catalog installs must update their commit pin to receive new plugins.
- **`privacy_*` & external MCP**: `privacy_tree` returns only <code v-pre>{{ov_privacy:…}}</code> references (resolve via `privacy_resolve`); `invoke_mcp_tool` calls external registered MCP tools without retries due to side effects.
- **`write`, `edit`, `add_resource`**: Writes are allowed under `viking://resources`, `viking://user`, and `viking://agent` (new file extensions: `.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`); user `skills/`, `peers/`, `privacy/`, and `sessions/` are read-only; use `add_skill` for skills rather than writing `viking://agent/skills`. Local `add_resource` returns a signed upload URL (600s default TTL) that triggers ingestion after upload; remote URLs ingest directly.
- **Schemas & identity**: Schemas flatten at server start for OpenAPI 3.0 subset clients (e.g. Gemini) while preserving full validation (e.g. `read` accepts a single string). Identity follows REST [Authentication](../guides/04-authentication.md).

<a id="agent-callable-tools"></a><a id="rule-search-across-agents"></a><a id="openclaw-tools"></a><a id="hermes-tools"></a>

### Tools by integration

| Integration | Tool naming | `rule_search` tool & notes |
|---|---|---|
| Coding shared-flow hosts (default), Agent Plugins, MCP clients | Host MCP namespace | Server `rule_search` |
| OpenCode, pi, Gateway, VikingBot | `openviking_<tool>` | `openviking_rule_search` (VikingBot MCP: `mcp_<server>_rule_search`) |
| DSH / Desktop | `mcp__openviking__<tool>` | `mcp__openviking__rule_search`; one proxy per profile (process-level actor peer; `remember` unbound to session) |
| GitHub Copilot / Qoder CLI | `openviking-<tool>` / lazy `mcp_call` | Server `rule_search` |
| [OpenClaw](#openclaw) | `openviking__<tool>` | `openviking__rule_search`; needs OpenClaw 2026.8.1+ & sender ID (no CLI backend); filter via `tools.deny` or `mcp.servers.openviking.toolFilter`; `sender` mode sends sender peer, `assistant`/`none` sends none ([migration](./03-openclaw.md#upgrade-notes)) |
| [Hermes](#hermes) | `mcp__openviking__<tool>` | `mcp__openviking__rule_search`; `config.yaml` `mcp_servers.openviking` via `hermes memory setup openviking`; HTTP MCP needs no Node.js, sends agent peer across platforms/cron/subagents ([migration](./05-hermes.md#upgrade-notes)) |
| [magpie](#magpie) | Bridged at load (install prefix) | Server `rule_search` with Magpie prefix |
| LangChain / Open WebUI / MS Agent Framework | `viking_*` / `ov_*` / dynamic MCP | `viking_rule_search` / `ov_rule_search` / `rule_search` (+ optional prefix) |

Extra caveats: **pi** registers tools only when unbypassed and `/mcp` handshake succeeds (retried later; `mcpEnabled: false` disables; root API key gets 403 on `/mcp`). **Codex** forwards only env vars in `.mcp.json` `env_vars`.

<a id="_3-5-type-boundaries-for-writes-and-deletes"></a><a id="_3-5-1-write-boundary"></a><a id="_3-5-2-delete-boundary"></a>

### Write and delete limits

Server namespace checks apply to every delete: caller needs manage permission (users being deleted are refused); `viking://` and `viking://user` are undeletable; deleting `viking://resources`, `viking://agent`, or `viking://user/<id>` requires `ROOT`; non-root cannot write `viking://temp` root; URIs hidden by actor-peer view are refused. Client-side limits:

| Entry point | Scope | Client limits |
|---|---|---|
| MCP `forget` (all MCP hosts incl. OpenClaw & Hermes) | Any URI | Non-recursive unless `recursive=true`; no type/score check (host permissions & server ACL apply) |
| `ov rm` / `ov tui` (`d`) | Any URI / non-root URIs | `ov rm` has no prompt (`-r` recursive); `ov tui` confirms |
| LangChain `viking_forget` / Open WebUI | Any URI / none | LangChain requires `profile="admin"` or `allow_forget=True`; Open WebUI has no delete tool |

Manage skills with `add_skill`, `ov add-skill`, `POST /api/v1/skills`, `ov skills remove`, or `DELETE /api/v1/skills/{name}` (`add_resource` refuses skill URIs; `forget`/`ov rm` leaves privacy config behind; see [Skills](../api/04-skills.md)).

<a id="_3-dimensions-in-detail"></a><a id="_3-2-automatic-recall-and-injection"></a><a id="_3-2-1-mechanism-foundation-one-shared-pipeline-two-server-side-paths"></a>

## Automatic recall and session-start context

### How recall reaches the server

Shared-flow hosts try up to three paths in order (counterpart hosts OpenClaw and Hermes fail closed on any actor-scoped error—400, 422, 404, 5xx, or timeout—returning no context instead of broadening):

1. **Context search**: `POST /api/v1/search/search` with `mode: "context"`, `purpose: "coding"`, and session ID. Unconfigured budgets/quotas/expansion/digest use server defaults (1,600-token `max_tokens`). Returns facts, resource summaries, and skills (same for OpenClaw, Hermes, magpie, and gateway; retired Hermes `recall_resources` has no effect).
2. **Legacy recall**: Falls back to `/api/v1/search/recall` if context search is unavailable. HTTP `400`/`422` stops recall for that turn (hook warning on Codex/Claude Code; stderr elsewhere).
3. **Plain `find`**: Searches `viking://~/memories` and `viking://~/skills` and ranks locally (`recallTokenBudget`, `recallMaxContentChars`, `recallPreferAbstract` apply only here).

- **Context vs. list mode**: Context mode expands queries from conversation history when `retrieval.enable_intent` (default on) and prior messages/overview exist (original query first + up to 3 planned queries) and tracks an injection ledger. List mode (when `mode` is omitted) may replace the query and skips the ledger.
- **Cross-turn dedup (`dedup_turns`)**: Server default is **0** (off); shared flow sends **5** (`recallDedupTurns`; disable via `OPENVIKING_RECALL_DEDUP_TURNS=0`). Counts recalls per session (not messages). Counterpart hosts key recall caches and duplicate-prompt guards by peer.

<a id="_3-2-2-decision-matrix"></a>

### Recall by integration

Queries strip prior injected blocks, apply `recallQueryFilters` and `minQueryLength`, and deduplicate identical event IDs or same text within 500 ms.

| Integration | Runs on | Injection target |
|---|---|---|
| Shared-flow hook hosts | Every prompt | Prompt hook extra context (e.g. `additionalContext`), `<openviking-context>` |
| Antigravity / OpenCode | First model call per turn / once per prompt | Persistent `systemMessage` step / message metadata reused across steps |
| DSH / pi | Every `agent/pre-step` / `context` | Appended user message (DSH) / prepended to last user message (pi) |
| OpenClaw / Hermes | `before_prompt_build` / `prefetch` | `prependContext` (cached for prompt retries) / returned `<openviking-context>` |
| magpie / Gateway | `onRequest` (new turn) / every new user message | Attached & position-replayed (magpie) / appended to message (gateway) |

<a id="_3-2-3-profile-opening-injection"></a><a id="session-start-context"></a><a id="_3-2-4-timeout-and-budget-chain"></a><a id="timeouts-and-budgets"></a>

### Session-start context and budgets

Shared-flow hosts inject one `<openviking-context source="session-start">` block holding `<user-profile>` (`viking://user/<space>/memories/profile.md`), `<available-memories>` (`preferences/` and `entities/` index), and `<available-skills>` (`GET /api/v1/skills`). With an actor peer, `viking://user/<space>/peers/<peer>/memories/` is appended (deduplicating lines shared with the user profile). Hosts without session-start delivery ([Host differences](#host-differences)) inject on the first prompt concurrently with recall and reinject after compaction; counterpart hosts add each peer's profile on first appearance. pi injects profile into the system prompt; the gateway injects `soul.md` and profile at conversation start.

- **Budgets**: `profileTokenBudget` (default 10,000; CJK = 1.5 tokens, other = 4 chars/token) gives half to profiles (user first, peer remainder or 1-line URI pointer if < 200 tokens left; oversized keeps first 8 lines + tail) and half to indexes (`... +N more`). `skillCatalogTokenBudget` (default 1,200, `OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET`; off via `skillCatalog` / `OPENVIKING_SKILL_CATALOG` or `0`) prioritizes user over same-name account skills (~40-token descriptions degrading to names then count). `sessionStartMaxBytes` caps UTF-8 bytes at 9,500 (Claude Code/Codex, avoiding ~10k file spill) and 20,000 (ZCode, 32 KB drop limit), dropping memory index before skill catalog.
- **Resume & compaction**: Unchanged profiles are skipped on resume. `resumeArchiveInject` (default off) adds latest archive overview (up to half `sessionStartMaxBytes`). `sessionHistoryPointer` (default on) points the model to `session_history` on the next model-visible event.
- **Timeouts & deadlines**: Server cuts query expansion at 5s (`retrieval.recall_intent_timeout_s`) and digest rewrite at 30s (`retrieval.recall_rewrite_timeout_s`); shared flow raises context timeout floors to >= 15s (expansion) and >= 45s (digest; see [Tune recall latency](./19-recall-tuning.md#request-timeout)). All calls in one event share one `budgets` deadline: 20s (Claude Code), 125s (Codex, incl. compressor), 25s (pi), 17s (other hook hosts), mapped recall timeout (OpenClaw), 4s recall / <8s process cap (Hermes), and 1s default / 100ms min (magpie). Legacy 4,000-char OpenClaw/Hermes caps are removed.

<a id="_3-2-5-recall-digest"></a><a id="_3-2-6-injection-backflow-protection"></a><a id="keeping-injected-context-out-of-capture"></a>

### Recall digest

Server context search accepts `rewrite` (`false`/`true`/`"auto"`, default `false`) and `rewrite_max_bullets` (default 6, 1–20), using `query_planner` (`true` falls back to main `vlm`; `"auto"` requires `query_planner`). Digests start with `OpenViking memory digest:` with `- ` bullets <= 500 chars citing result `viking://` URIs (uncited bullets dropped); `stats.rewrite="no_relevant"` returns an empty block without updating the dedup ledger; >30s falls back to unrewritten context. Applies only to automatic recall ([Tune recall latency](./19-recall-tuning.md)).

Plugins set mode via `OPENVIKING_RECALL_COMPRESS` (`recallCompress`, alias `recallRewrite`; default `off`; legacy `1`/`0` = `auto`/`off`). Server digest works on all shared-flow hosts (not legacy bundled Hermes); `no_relevant` cancels injection:

| Mode | Behavior |
|---|---|
| `off` / `server` | No digest / send `rewrite: true` and prefer server digest |
| `client` / `auto` | Local compressor only (Claude Code & Codex) / local compressor if available on Claude Code & Codex, else `rewrite: "auto"` (all other hosts send `rewrite: "auto"`) |

- **Local compressors**: **Claude Code** runs `claude -p --model sonnet --effort low --strict-mcp-config` (7d probe cache, 110s `recallCompressTimeoutMs` capped by prompt budget, skips < 1,500 chars, edit-distance URI matching, raw fallback). **Codex** runs read-only ephemeral `codex exec` from `~/.codex/models_cache.json` (`gpt-5.3-codex-spark`, then `gpt-5.6-luna` low effort; 7d cache, 110s timeout, 4,000-char cap; one failure disables until `SessionStart`). **DSH** uses the prompting agent's LLM service.
- **Backflow protection**: Shared capture strips `<openviking-context>`, digest blocks, metadata fences, and timestamp prefixes before saving. OpenClaw also strips sender envelopes and compactor messages; Hermes captures its own tool calls and results.

<a id="_3-3-session-and-commit-lifecycle"></a><a id="_2-3-server-side-session-and-commit-semantics"></a><a id="_3-3-1-mechanism-foundations"></a>

## Capture and commits

### How server sessions and commits work

- **Implicit creation & two-phase commit**: First message write or context-mode recall creates the session. `POST /api/v1/sessions/{id}/commit` archives messages synchronously (phase 1) and returns a background extraction `task_id` (phase 2).
- **`keep_recent_count`**: Defaults to `0` on server and shared flow (incl. OpenClaw, Hermes, magpie; old OpenClaw retention settings are retired). pi takeover sends the message count of its last 3 user turns.
- **Auto-commit policies**: Per-session pending-token threshold and idle timeout set via `POST /api/v1/sessions`, `PATCH /api/v1/sessions/{id}/config`, SDK, `ov session new --auto-commit-policy-json` / `ov session config set`, or `server.user_config_defaults.auto_commit_policy`. Needs server >= 0.4.13 (>= 0.4.14 to patch existing sessions, which shared flow does after first write). Idle commits require `memory.session_auto_commit.enabled=true` (default `false` self-hosted; on by default on Volcengine managed service).
- **Batching & large tool output**: Shared flow sends up to 100 messages per `POST /messages/batch` (single-message fallback on 404/405). Server externalizes tool output > 20,000 chars into `tool_output_ref`; plugins set `captureToolMaxChars` to 1,000,000 as a safety net.

<a id="_3-3-2-regular-commit-triggers"></a>

### When each integration commits

Shared-flow baseline: turn end advances cursor past accepted/queued transcript turns; after first write, plugin sets server policy (`commitTokenThreshold` 100,000, `commitIdleSeconds` 1,800 [0 disables; <300 clamps to 300]); pre-compaction (`autoCommitOnCompact`) and session end capture and commit; session start replays the offline queue. Missing events are in [Host differences](#host-differences); host-specific rules:

| Integration | Commit specifics |
|---|---|
| Claude Code / Codex | Claude: `SubagentStop` commits subagent session, `PreCompact` runs in-hook; Codex / TraeCode CLI 2.0: `SessionEnd` always detaches (1s default / 3s max), `PreCompact` runs in-hook |
| Kimi Code / Copilot | Kimi `Interrupt` commits in-hook (2s budget); Copilot transcript lags `agentStop` (detached TUI catches it; `-p` sends on `sessionEnd`) |
| pi | `/viking commit` commits immediately; takeover owns commits and skips setting server policy |
| OpenClaw / Hermes | OpenClaw: server policy + `before_compaction`, reset, `session_end`; Hermes: 20,000-token policy + pre-compression, session end, reset/branch/resume (skips non-main writes) |
| magpie / Gateway / ov CLI | magpie: server policy only (short sessions need idle commits); Gateway: 100k tokens (keep 10) or 30m idle (or server-managed); CLI: `ov session commit`, `ov add-memory` |

<a id="_3-3-3-shutdown-method-×-harness-outcome-matrix"></a>

### What happens at exit

Hosts with a working session-end event capture remaining turns and commit on normal exit. Hosts listed under "Commit at session end" in [Host differences](#host-differences), Codex < 0.145, and any `kill -9` or crash rely on the server's [idle commit](#how-server-sessions-and-commits-work) (idle time is sent with the policy). Exit-specific details:

| Integration | Exit behavior |
|---|---|
| Claude Code / Codex | Claude detaches `SessionEnd` into a SIGHUP-safe process group; Codex fires `SessionEnd` on double `Ctrl+C` (not single) |
| Qoder CLI / Copilot | Fires on `/exit` and headless `-p` end; Copilot skips sessions closed before first prompt |
| OpenCode / DSH / pi | OpenCode commits on session deletion; DSH `session/dispose` (3s, skipped on 2nd `Ctrl+C` or web tab close); pi `session_shutdown` (3s unless takeover on) |
| OpenClaw / Hermes / magpie | OpenClaw `session_end` & Hermes callback commit via shared flow; magpie waits for server policy |
| LangChain / Open WebUI / MCP | No session hooks (`DELETE /mcp` closes protocol session only); LangChain relies on caller `close()` |

<a id="_3-3-4-pending-queue-offline-compensation-comparison"></a>

### Offline retries

| Integration | On write failure |
|---|---|
| Coding shared-flow hosts | `~/.openviking/pending` disk queue, replayed at session start, kept 7 days |
| OpenClaw / Hermes / magpie | Dedicated state/queue/cache dirs; OpenClaw throws on unqueued `commitTurn` for host retry; Hermes uses `$HERMES_HOME/openviking/` (recovers old markers for 1 migration version); magpie catches up on later requests |
| Gateway / LangChain / Log ingestion | Gateway catches up next turn end; LangChain retries commits in memory & raises `OpenVikingPartialWriteError` with counts; Log ingestion checks SQLite cursor vs. server count |

Shared queue semantics: replays up to 50 entries/start (2 on Kimi Code), 3 attempts/entry, stopping on failure to preserve order (new captures replay their session's queue first). Delivery is **at least once** (lost acks can duplicate; `turn_id` does not deduplicate on the server). Queues network errors, 408, 429, 5xx, and non-server 2xx (e.g. login redirects); drops other 4xx; auth/queue failures wait for the next capture.

<a id="_3-3-5-subagent-session-comparison"></a>

### Subagents

| Integration | Subagent handling (`skipSubagentSessions` disables capture where supported) |
|---|---|
| Claude Code / OpenCode / DSH | Dedicated sessions: `cc-<id>__subagent-<agent_id>` (committed on `SubagentStop`), `oc-<parent>__subagent-<child>`, DSH child session |
| Other coding hosts / Log ingestion | Not captured (GitHub Copilot also skips recall); Claude Code log adapter skips sidechain/meta records |
| OpenClaw / Hermes | OpenClaw isolates flow state per session ID (`bypassSessionPatterns`, no MCP tools without sender); Hermes cron/subagent/flush can recall & call MCP tools (incl. writes) but skip automatic capture/commits/mirroring |

<a id="_3-4-compaction-takeover"></a><a id="_3-4-1-decision-matrix"></a>

## Host compaction

Shared-flow hosts (including OpenClaw and Hermes) capture and commit before compaction (where supported; [Host differences](#host-differences)), let the host summarize, then emit the `session_history` pointer and reinject profile context as needed. The **OpenViking gateway** summarizes older turns at 90% of the model context window using the same model; **pi** supports optional archive takeover.

<a id="_3-4-2-pi-takeover"></a>

### pi takeover

- **Behavior & trigger**: Leaves pi's stored history intact; rewrites each `context` event so messages before a boundary become one synthetic user message `[OpenViking Session Context]` (archive overview capped at 3,000 tokens, timestamped just before the first kept message to preserve prompt caching). Triggers at ~30,000 tokens keeping the last 3 user turns (`keep_recent_count`).
- **Overview & fail-open**: Polls the archive overview up to 15x at 2s intervals and stores the boundary as `ov-takeover` in pi's branch. Falls back to full history on fingerprint mismatch, shorter history, or empty overview (boundary stays put and pending count resets). When active, `session_before_compact` returns the OpenViking summary unless `firstKeptEntryId` is absent.

<a id="_3-4-3-openclaw-contextengine"></a><a id="_3-4-4-pi-vs-openclaw-takeover"></a><a id="pi-takeover-and-openclaw"></a>

### OpenClaw context engine

Unlike pi's optional archive takeover, OpenClaw delegates history and compaction to the host and uses its context-engine slot solely for reliable turn delivery: `assemble()` passes messages through, `compact()` delegates to OpenClaw, recall runs only in `before_prompt_build` (requiring conversation-access permission), and `commitTurn` throws unless sent or durably queued (standalone runners can use `afterTurn`). `contextManagementMode=openviking` runs in native mode with a notice; use `openviking__session_history` for saved transcripts.

<a id="_3-6-degradation-and-fault-tolerance"></a><a id="_3-6-1-decision-matrix"></a><a id="_3-6-2-common-timeouts"></a><a id="shared-timeouts-and-locks"></a>

## When the server is unavailable

Recall fails open so model traffic continues, though requests can wait until their deadline.

| Integration | Unreachable behavior | Wait cap |
|---|---|---|
| Shared-flow hosts / OpenClaw / Hermes | No recall injected; retryable writes queued (OpenClaw retries unacknowledged `commitTurn`) | Event budget (Hermes < 8s prefetch) |
| magpie / Gateway / ov CLI | Traffic continues (magpie tool discovery needs reload) / Gateway forwards without memories / `ov` exits 1 (`ov health` & table `ov status` exit 0) | Hook budget / 2s recall / N/A |

Shared-flow safeguards: no preliminary health check; unsupported context search is cached so later turns skip straight to fallback; unconfigured plugins (no `ovcli.conf`, `ov.conf`, or env URL) are no-ops. Shared HTTP timeout defaults to 15s (1s min; magpie lowers to 100ms), bounded by the event deadline. A per-session lock serializes events (capture fails if unavailable). MCP proxy requests time out after 15s (`DELETE /mcp` 2s); server MCP is stateless (OpenClaw/Hermes use host-managed HTTP MCP).

<a id="_3-1-integration-forms-installation-and-configuration"></a><a id="_3-1-1-decision-matrix"></a><a id="claude-code"></a><a id="codex"></a><a id="codex-and-traecode-cli-2-0"></a><a id="trae-cli-traecode-cli-2-0"></a><a id="cursor"></a><a id="trae-and-trae-cn"></a><a id="trae-trae-cn-ide-editions"></a><a id="zcode"></a><a id="kimi-code"></a><a id="kimicode"></a><a id="codebuddy-code"></a><a id="qoder-cli"></a><a id="github-copilot"></a><a id="antigravity"></a><a id="opencode"></a><a id="dsh"></a><a id="dsh-deepseek-harness"></a><a id="pi"></a><a id="pi-pi-coding-agent-extension"></a>

## Installation, sessions, and settings

| Integration | Installed with | Session ID | Settings source |
|---|---|---|---|
| Coding shared-flow hosts | [Unified installer](#unified-installer) (Claude/Codex also marketplace; OpenCode npm; DSH `dsh plugin add` / Desktop; TraeCode CLI `--harness trae-cli`) | `<prefix><id>` (prefixes below; subagents `cc-...`, `oc-...`) | [Shared settings](#settings-and-workspace-files) (`plugin.<host>`; DSH then Cordis patch) |
| OpenClaw | ClawHub, npm, or offline bundle + `openclaw openviking setup` | Session UUID or SHA-256 of key | `openclaw.json` + env vars |
| Hermes catalog plugin | `hermes plugins install openviking --enable` + `hermes memory setup openviking` | Hermes session ID | Profile `.env`, linked `ovcli.conf`, `config.yaml` |
| magpie / Gateway / ov CLI | Magpie plugin / Base URL + API key / npm, `uv`, cargo, Releases | `magpie-<scope>` / per-conversation / none | Magpie config / Studio / `ovcli.conf` profiles |

Coding session prefixes: `cc-` Claude Code, `cx-` Codex & TraeCode CLI, `cu-` Cursor, `tr-` TRAE, `trcn-` TRAE CN, `zc-` ZCode, `kc-` Kimi Code, `cb-` CodeBuddy Code, `qd-` Qoder CLI, `cp-` GitHub Copilot, `ag-` Antigravity, `oc-` OpenCode, `dsh-` DSH, `pi-` pi.

<a id="_3-1-2-unified-installer"></a>

### Unified installer

`examples/memory-plugin-shared/install.sh` (macOS/Linux) and `install.ps1` (Windows) install all 15 coding hosts and optionally `ov` CLI (OpenClaw, Hermes, and magpie use their own channels):

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# With options:
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# With options:
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

:::

- **Behavior**: Shows a multi-select menu when `--harness` is omitted (reads `/dev/tty` when piped), uses local checkout inside the repo, marks hook/MCP entries with `OPENVIKING_INTEGRATION_ID`, backs up edited files to `.bak` (`0600` atomic write on Unix), and writes `~/.openviking/ovcli.conf` (masking existing keys). `--uninstall` removes Cursor, TRAE, TRAE CN, ZCode, Kimi Code, CodeBuddy Code, Qoder CLI, Copilot, and Antigravity; other hosts uninstall via their own plugin manager.
- **Node.js & Windows (Beta)**: Requires Node.js 18+ (macOS/Linux) or 22+ (Windows). Windows runs in built-in PowerShell with no WSL, Git for Windows, or admin rights (`~` = `%USERPROFILE%`, use `$HOME` in PowerShell; inherits user-profile ACLs). Can install user-scoped Node LTS under `%LOCALAPPDATA%\OpenViking\node` (add `--install-node` with `--yes`/non-interactive, then reopen terminals/editors). For plain `irm ... | iex`, set env vars `OPENVIKING_YES=1`, `OPENVIKING_HARNESS`, `OPENVIKING_URL`, `OPENVIKING_API_KEY`, `OPENVIKING_LANG`, `OPENVIKING_INSTALL_NODE=1`. Quit open agents if files are locked; Windows on Arm skips `ov` CLI.

<a id="_3-1-3-credential-systems"></a>

### Credential sources

| Used by | Server URL | API key | Identity | Auth header |
|---|---|---|---|---|
| Coding hosts, Agent Plugins | `OPENVIKING_URL`, then `OPENVIKING_BASE_URL` | `OPENVIKING_BEARER_TOKEN`, then `OPENVIKING_API_KEY` | `OPENVIKING_ACCOUNT`, `OPENVIKING_USER`, `OPENVIKING_PEER_ID` | Shared Bearer headers |
| OpenClaw | `openclaw.json`, `OPENVIKING_BASE_URL`, `OPENVIKING_URL` | Config key, `OPENVIKING_API_KEY`, or SecretRef | Config account/user; event/requester peer | Shared header builder |
| Hermes | `OPENVIKING_ENDPOINT` or linked config | `OPENVIKING_API_KEY` or linked config (`.env` for MCP) | Trusted account/user; agent (MCP), sender (recall) | Wizard HTTP MCP headers |
| magpie / ov CLI | Plugin config / `ovcli.conf` | API key or LDAP/OIDC auth (precedence) / `ovcli.conf` | Config + headers / `--account`, `--user`, `--actor-peer-id` | Auth > API key / `X-API-Key`, Basic, or Bearer (2+ dots => Bearer) |

For coding hosts: `OPENVIKING_CREDENTIAL_SOURCE` (`auto` default, `env`, `cli`) controls lookup—in `auto`, any credential env var overrides `ovcli.conf`; `env` reads no files and defaults to `http://127.0.0.1:1933`. Hooks and the MCP proxy share one resolver and ignore cwd. `X-OpenViking-Account` and `X-OpenViking-User` are sent only in trusted mode. Full order: [Client configuration](../configuration/02-client.md#connection-and-authentication) and [plugin development guide](./18-plugin-development.md#_4-2-credentials-are-not-ordinary-workspace-settings).

<a id="_3-1-4-configuration-layers"></a>

### Settings and workspace files

Coding hosts resolve behavior settings highest-first: `OPENVIKING_*` env vars > per-machine workspace registry > `.openviking/config.local.json` and `.openviking/config.json` > `ovcli.conf` `plugin.<harness>` > `ovcli.conf` `plugin` > legacy `ov.conf` harness section. Workspace files cannot set credentials ([Plugin settings](../configuration/02-client.md#plugin-settings)). OpenClaw (`openclaw.json`), Hermes (profile config, no workspace dir), and magpie keep their own config layers and state/queue/cache directories.

- **High-frequency environment overrides**: `OPENVIKING_AUTO_RECALL` (`autoRecall`, default `true`), `OPENVIKING_AUTO_CAPTURE` (`autoCapture`, default `true`, alias `syncTurns`), and `OPENVIKING_DEBUG_LOG` (`debugLogPath`, overrides the per-harness debug log file path).
- **Workspace vs. counterpart peer**: Coding hosts (and magpie with a client dir) derive a workspace peer from normalized git `origin` URL (explicit peer wins; missing dir yields none; [Workspace peer](../configuration/02-client.md#workspace-peer)). OpenClaw (`sender` default incl. owner, untagged assistant/tool, separate cross-channel IDs; `assistant` tags recall/capture only) and Hermes (platform `<platform>.<sender>`, configured agent peer for assistant, none for CLI; `recall_scope: peer` scopes to actor, `shared`/unset searches all) derive peers from conversation identity, never cwd. Peers partition context within one authenticated user and are not an authorization boundary.
- **Host-specific settings**: `OPENVIKING_WRITE_PATH_ASYNC` applies where [Host event reference](#host-events) lists "yes" under "Writes may detach"; `OPENVIKING_RECALL_COMPRESS=client` applies to Claude Code and Codex; `OPENVIKING_SEAL_SECRETS` (`sealSecrets`) applies to [Claude Code](./02-claude-code.md#seal-secrets) and [pi](./11-pi.md#seal-secrets).

<a id="_3-7-additional-ux-comparison"></a><a id="other-host-features"></a><a id="_4-harness-profile-cards"></a><a id="notes-by-integration"></a>

## Host features and integration notes

Coding hook hosts ship from `examples/agent-hook-plugin/` with 5 skills (`openviking-memory`, `openviking-skills`, `ov-experience-memory`, `openviking-rule-search`, `ov-memory-doctor`), `ov-memory-doctor`, and the host-supported `viking://` guard (denies `viking://` file-tool paths; attaches a shell notice; [Host differences](#host-differences)). Notable host extras: **Claude Code / Codex** add a setup wizard and local compressor (Claude Code adds status line, `/openviking-memory:ov`, [seal secrets](./02-claude-code.md#seal-secrets)); **Cursor** adds an always-on rule; **Antigravity** exposes skills as `/<name>`; **OpenCode / DSH / pi** omit skills when plugin MCP is off (pi adds status line, `/viking`, `/viking commit`, [seal secrets](./11-pi.md#seal-secrets)).

- <a id="openclaw"></a>**OpenClaw** (2026.8.1+): Setup writes the conversation-access grant needed for recall; session IDs stay stable; ships updated MCP skills, setup/status commands, and `debug` logs (retired tool controls, managed-context mode, retention, trace/query-config, local uploads in [upgrade notes](./03-openclaw.md#upgrade-notes)).
- <a id="hermes-nous-research"></a><a id="hermes"></a>**Hermes** ([`examples/hermes-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/hermes-plugin), Python + Node.js): After upgrading to 3.0, rerun `hermes memory setup openviking` (incl. Quick Local) to create `mcp_servers.openviking`; Quick Local may need `/reload-mcp` after startup and re-setup on port change; includes native context mirror and `hermes memory status`. Older bundled Hermes builds load their bundled copy until migrated ([migration notes](./05-hermes.md#upgrade-notes)).
- <a id="magpie"></a>**magpie** ([`examples/magpie-memory-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/magpie-memory-plugin)): Discovers server MCP tools at load (on by default; `status`/`ls` became `health`/`list`), preserves position-based replay, adopts capture cursors (removing old snapshots), and yields recall/capture to native-plugin context blocks or `nativeAgents` (MCP tools alone do not; no `X-OpenViking-Plugin` header). Disable duplicate tools per agent in **Magpie Library** when coexisting with a native plugin ([coexistence](../guides/15-gateway.md#when-both-are-in-use)).
- <a id="ov-cli"></a><a id="_5-ov-cli-command-reference"></a><a id="_5-1-command-tree"></a><a id="_5-2-global-options-and-unique-mechanisms"></a><a id="_5-3-capabilities-only-the-cli-has"></a>**ov CLI** ([CLI setup](../getting-started/05-cli-setup.md), [JSON output](../api/01-overview.md#cli-output-format)): Rust REST client adding `ovcli.conf` profiles, `ov admin`, `--sudo`, `ov privacy`, snapshots/backup/restore/export/import, `ov reindex`, `ov system crypto init-key`, `ov tui`, and auto-commit policy flags. Script caveats: `ov rm` does not confirm (`-r` recursive); `ov health` and table `ov status` exit `0` even when unhealthy; default `echo_command` prints `cmd: …` before search/browse results even with `-o json`; compact JSON uses `{"ok": true, "result": …}` except `ov config` (`{"status": "ok", "result": …}`); unset display language exits `2` non-interactively; `ov doctor` is Python-only (`uv tool install openviking`).

<a id="_6-custom-agent-integration-guide"></a><a id="_6-1-integration-path-×-capabilities-you-get"></a><a id="_6-2-path-1-direct-mcp-connection-recommended-starting-point"></a><a id="_6-3-path-2-programmatic-integration"></a><a id="_6-4-path-3-reuse-a-reference-implementation-for-automatic-hooks"></a><a id="_2-2-the-memory-plugin-shared-layer"></a>

## Build your own integration

| Approach | Effort | Tools | Automatic recall & capture | Commits |
|---|---|---|---|---|
| [OpenViking gateway](../guides/15-gateway.md) | Minutes | Server MCP (run by gateway) | Gateway | Gateway |
| [Connect over MCP](#connect-over-mcp) / [Agent Plugins](./15-agent-plugins.md) | Minutes | Server MCP (+ skills in Agent Plugins) | None | Only `remember` |
| [HTTP API, SDK, or LangChain](#call-the-http-api-or-sdk) | Hours | Caller-defined | Custom or LangChain middleware | Caller-defined |
| [Add a shared-flow host](#reuse-the-shared-plugin-code) | Days | Server MCP via proxy | Full [baseline](#shared-baseline) | Depends on wired events |

### Connect over MCP

Streamable HTTP clients connect to `/mcp` (other formats: [MCP clients](./06-mcp-clients.md); stdio-only: [Agent Plugins proxy](./15-agent-plugins.md)). Use a user or admin API key (`X-OpenViking-Account`/`X-OpenViking-User` apply only in trusted mode) and optional `X-OpenViking-Actor-Peer` ([Authentication](../guides/04-authentication.md)):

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

- <a id="call-the-http-api-or-sdk"></a>**HTTP API / SDK**: Recall via `POST /api/v1/search/search` (`mode: "context"`, `session_id`, `dedup_turns`, optional `rewrite`), write via `POST /api/v1/sessions/{id}/messages/batch` (<= 100 msgs), commit via `POST /api/v1/sessions/{id}/commit`, read via `GET /api/v1/content/read` ([Sessions](../api/05-sessions.md), [Retrieval](../api/06-retrieval.md)). **LangChain / LangGraph** (`pip install langchain-openviking`) provides `OpenVikingContextMiddleware` (`<openviking_context>`, `CommitPolicy` default `never`, reads retry once, `OpenVikingPartialWriteError`; [guide](./07-langchain-langgraph.md)); **Open WebUI** runs `python -m openviking_openwebui`.
- <a id="reuse-the-shared-plugin-code"></a>**Reuse shared plugin code**: Reuse `examples/agent-hook-plugin/` (`lib/` + `lib/flow/`; add `hosts/<host>/host.mjs` or call `runStage` in-process) for the full baseline, or `agent-plugins/` (`plugin.json`, `skills/`, `mcp.json`, `plugin.test.mjs`) for tools-only packaging ([plugin development guide](./18-plugin-development.md)). Follow three rules: (1) use context-mode recall with `session_id` and `dedup_turns`; (2) never let an adapter timeout cut the shared deadline; (3) commit at shutdown or set a [server auto-commit policy](#how-server-sessions-and-commits-work) with idle timeout, then verify in the real host.

<a id="other-integrations-at-a-glance"></a><a id="integrations-that-do-not-run-the-shared-flow"></a><a id="_7-appendix-non-coding-integrations-at-a-glance"></a>

## Other integrations

| Integration | Type | Tools | Recall / Sessions & commits | Failure handling |
|---|---|---|---|---|
| [OpenViking gateway](../guides/15-gateway.md) | Model-path proxy | Server MCP (`openviking_<tool>`) | Every message + soul/profile; commits 100k tokens or 30m idle; summarizes at 90% | Forwards without memories (2s recall cap); catches up next turn |
| [Open WebUI](./08-community-plugins.md#open-webui-tool-server) | Standalone OpenAPI tool server | 8 (`ov_search`, `ov_rule_search`, `ov_recall_memories`, `ov_add_memory`, `ov_list_memories`, `ov_read_resource`, `ov_add_resource`, `ov_session_status`); no delete | No recall / no sessions | No retries; `/health` echoes config without contacting server |
| [LangChain / LangGraph](./07-langchain-langgraph.md) | Python SDK adapters | 12 via `create_openviking_tools()` (`viking_forget` off by default) | Middleware before model calls; caller session/thread IDs; `CommitPolicy` default `never` | Reads retry once; partial writes raise `OpenVikingPartialWriteError` |
| [Agent Plugins](./15-agent-plugins.md) | Portable stdio-to-HTTP MCP package | Server MCP + skills; no hooks | No recall; only `remember` | Proxy retries once on 401/403 (fresh creds) and 400/404 (new session) |
| [MCP clients](./06-mcp-clients.md) | Direct `/mcp` | Server MCP | No recall; only `remember` | Client-managed |
| [Log ingestion](./09-log-ingestion.md) | `openviking-server ingest` (off by default; needs `ingest.enabled` + adapter `enabled`) | None (import only) | `{prefix}__{harness}__{id}`; commits at 6,000 tokens or 5s idle (`keep_recent_count` 0) | SQLite cursor, single-instance lock, crash count check; adapters: Claude Code, Codex, Hermes, OpenCode, OpenClaw, Cursor |
| [OpenViking Helper](./14-openviking-helper.md) | Closed-source desktop app | Not covered here | Not covered here | Not covered here |

<a id="host-events"></a>

## Host event reference

Generated from host modules (`node examples/memory-plugin-shared/host-table.mjs --lang en`).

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

- **Tool call** runs the `viking://` guard. **Writes may detach** means turn-end, compaction, and session-end writes can reply immediately and finish detached (`writePathAsync`, default on; Claude Code/Codex `PreCompact` runs in-hook; Codex `SessionEnd` always detaches; "in-process" runs inside the agent process).

## Source notes

- **Server**: MCP tools (`openviking/server/mcp_endpoint.py`, `@mcp.tool`), write/delete checks (`openviking/storage/content_write.py`, `openviking/storage/viking_fs/_access.py`), auto-commit (`openviking_cli/utils/config/memory_config.py`, `openviking/session/auto_commit_policy.py`), gateway (`openviking_gateway/`).
- **Shared flow & hosts**: Settings (`examples/agent-hook-plugin/lib/config-schema.mjs`), flow (`examples/agent-hook-plugin/lib/flow/`, `host.d.mts`), table generator (`examples/memory-plugin-shared/host-table.mjs`), hook hosts (`examples/agent-hook-plugin/hosts/<host>/host.mjs`), in-process hosts (`examples/{opencode-plugin,dsh-memory-plugin,pi-coding-agent-extension}/host.mjs`, `examples/pi-coding-agent-extension/lib/takeover-core.mjs`).
- **Channel plugins**: OpenClaw (`examples/openclaw-plugin/{context-engine.ts,mcp-connection.ts}`), Hermes (`examples/hermes-plugin/{__init__.py,_flow.py,node/}`), magpie (`examples/magpie-memory-plugin/{host.mjs,decode.mjs}`).

## See also

- [Choose an agent integration](./01-overview.md) · [OpenViking gateway](../guides/15-gateway.md) · [Tune recall latency](./19-recall-tuning.md) · [Develop and maintain an agent plugin](./18-plugin-development.md)
- [MCP clients](./06-mcp-clients.md) · [MCP tools and protocol](../guides/06-mcp-integration.md) · [Client configuration](../configuration/02-client.md)
- [Retrieval API](../api/06-retrieval.md) · [Sessions API](../api/05-sessions.md) · [Authentication](../guides/04-authentication.md)
