---
description: Integrate OpenViking with OpenClaw, Hermes Agent, pi, LangChain / LangGraph, and community plugins such as AstrBot and Open WebUI.
---

# Agent Frameworks & Extensions

This guide covers agent frameworks and standalone extensions that have their own lifecycle, plugin format, or SDK integration rather than using the hook-script coding-agent wrapper.

## OpenClaw {#openclaw}

> **Alternative:** You can connect OpenClaw through [OpenViking Gateway](../gateway/overview.md) with no plugin installed—turn the plugin off, point the model Base URL at the gateway, and supply a gateway key so the gateway recalls context and saves conversations (requires a provider API key on the upstream; subscription logins cannot use the gateway). See [Connect Clients](../gateway/connect-clients.md).

Source: [`examples/openclaw-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin). Requires Node.js >= 22, OpenClaw >= 2026.8.1, and a running OpenViking server (see [Self-Hosted Deployment](../../operate/deployment/self-hosted.md)).

### Install and Verify

If upgrading from the incompatible legacy `memory-openviking` plugin, run the cleanup script first:

```bash
curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/examples/openclaw-plugin/upgrade_scripts/cleanup-memory-openviking.sh -o cleanup-memory-openviking.sh
bash cleanup-memory-openviking.sh
```

Install and configure via ClawHub:

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url https://openviking.example.com --api-key sk-xxx --json
openclaw gateway restart
```

Verify registration, server connectivity, and `contextEngine` registration:

```bash
openclaw openviking status --json
openclaw config get plugins.slots.contextEngine   # expect: openviking
```

Uninstall using [`uninstall-openclaw-plugin.sh`](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/upgrade_scripts/uninstall-openclaw-plugin.sh).

### Context Scope (`peer_role`), Shared Flow, and Tools

`peer_role` organizes context within one authenticated OpenViking user (it is not an authorization boundary between users). Set `--peer-role` during setup or under `plugins.entries.openviking.config`:

| `peer_role` | Context Layout | Behavior |
|---|---|---|
| `sender` (default) | `viking://user/<user_id>/peers/<sender_id>/memories/...` | User messages (including the owner) carry their sender's peer; assistant/tool messages carry none. Recall and tools use the current sender; cross-channel IDs stay separate, and recall always includes the shared user root. |
| `assistant` | `viking://user/<user_id>/peers/<assistant_id>/memories/...` | Assistant messages and automatic recall use the agent peer. MCP tools carry no agent peer because OpenClaw's connection resolver does not provide the agent ID. |
| `none` | `viking://user/<user_id>/memories/...` | No peer is attached; explicitly configured `none` is preserved on upgrade. |

Legacy `person` remains an alias for `sender`. `peer_prefix` applies only when `peer_role` is `assistant` (sender IDs are never prefixed). Changing scope does not move existing context.

OpenClaw runs the **shared OpenViking flow** while keeping OpenClaw's native conversation history and compaction:

- **Automatic recall & capture**: `before_prompt_build` injects `<openviking-context>` via `prependContext` (first prompt includes user profile + catalog; each peer's first appearance adds its profile; reused on prompt retries; profile can re-inject after compaction). Requires `plugins.entries.openviking.hooks.allowConversationAccess` (written by `setup`; there is no `assemble()` fallback). Completed turns arrive through `commitTurn` (standalone runners can use `afterTurn`), acknowledged only after server acceptance or durable queuing—otherwise OpenClaw keeps them in its outbox and retries (at-least-once delivery; lost acknowledgements can cause duplicates even with stable turn IDs). Standalone `afterTurn` writes queue in the plugin's offline queue and replay at session start.
- **Commits & `contextEngine` slot**: The server enforces the session token/idle commit policy (idle commits require `memory.session_auto_commit.enabled=true`); the plugin also commits before compaction, on reset, and at session end. The plugin keeps the `contextEngine` slot solely for reliable turn delivery—`assemble()` passes host messages through and `compact()` delegates to OpenClaw (read saved history via `openviking__session_history`).
- **Tools**: Connects directly to `/mcp` (`openviking__search`, `openviking__read`, `openviking__remember`, `openviking__add_skill`, `openviking__session_history`, etc., including write/delete tools; restrict via OpenClaw's `tools.deny` or `mcp.servers.openviking.toolFilter`). Tools require a requester with a sender ID—cron jobs, heartbeats, sender-less subagents, and CLI backends have no OpenViking MCP tools (automatic recall/capture still follow lifecycle settings). Client-local file/directory packaging for `add_resource` is removed; use remote URLs or the server upload flow.
- **Config keys** (`plugins.entries.openviking.config`): `baseUrl` (`http://127.0.0.1:1933`), `apiKey`, `peer_role` (`sender`), `peer_prefix` (`assistant` only), and `autoRecallTimeoutMs` (`15000`, clamped `1000–300000`).
- **Upgrade notes**: Upgrade OpenClaw to **>= 2026.8.1** first. Unset `peer_role` now defaults to `sender` (explicit `none` is preserved). Replace old tool names in prompts/skills with server MCP names (`openviking__*`); old native tools and `/add-resource`, `/add-skill`, `/ov-search`, `/ov-recall-trace`, `/ov-query-config`, `ov_recall_trace`, and `/api/openviking/recall-traces*` are removed. `contextManagementMode=openviking` runs with native history/compaction and logs a migration notice; retired keys (`commitTokenThresholdRatio`, `commitRetentionMode`, `commitKeepRecentCount`, `enabledTools`, `disabledTools`, `enableAddResourceTool`, `recallTargetTypes`, `recallResources`, `recallMaxInjectedChars`, `ingestReplyAssist*`, `agentExperience`, `traceRecall*`, `runtimeQueryConfigPath`, `targetUri`, `logFindRequests`) remain accepted with notices (use `debug` logs for diagnostics). The resolver takes over any existing `mcp.servers.openviking` entry. Existing session IDs and pending outbox turns are preserved.

## Hermes {#hermes}

> **Alternative:** You can also connect Hermes through [OpenViking Gateway](../gateway/overview.md) instead of installing the plugin; see [Connect Clients](../gateway/connect-clients.md).

Use OpenViking for persistent context in [Hermes Agent](https://hermes-agent.nousresearch.com/).

### Install and Setup

Run inside the target Hermes profile and accept both Python and Node.js dependency prompts (skip `hermes plugins install` if your Hermes release still ships the built-in provider, which omits Quick Local and the 3.0 shared-flow behavior below):

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
hermes
```

During setup:

1. **Context mode**: Choose **Personal Agent** (recalls shared context plus the current sender's context) or **Shared Agent** (shares conversation history per group/thread and recalls all senders under the same OpenViking user; asks for confirmation).
2. **Connection**:
   - **OpenViking Managed Service**: choose **Volcengine** or **BytePlus** and enter your API key (see [Cloud Providers](../../operate/deployment/cloud-providers.md); older plugin releases use **OpenViking Service (VolcEngine Cloud)** and **Custom** for BytePlus).
   - **Custom**: enter your self-hosted URL and credentials, or reuse a saved `ovcli.conf`.
   - **Quick Local**: installs a local OpenViking server and embedding model while reusing your supported Hermes LLM for context extraction. Keeps the server running after Hermes exits and stores `OPENVIKING_QUICK_LOCAL_API_KEY` in the profile's `.env`.

Setup also writes an HTTP MCP connection under `mcp_servers.openviking` in the profile's `config.yaml` (asking before replacing an existing entry; API keys are referenced from the profile's `.env` rather than copied into YAML). Automatic recall and capture run through a Node.js bridge (`@openviking/hermes-plugin`, matched to the plugin version) installed by Hermes/setup and never downloaded at runtime; without it, the plugin warns once and skips automatic operations while HTTP MCP tools remain usable.

### Shared Flow, Tools, and 3.0 Migration

- **Automatic context & identity**: `prefetch` injects `<openviking-context>` before model calls (first prompt adds user profile; each sender's first appearance adds its peer profile) and `sync_turn` captures turns. Hermes retains conversation history and compression; the plugin mirrors Hermes's native context additions, replacements, and removals. Platform user messages use `<platform>.<sender>` as peer, assistant messages use the configured agent peer, and CLI turns carry no peer (`recall_scope: peer` recalls shared + current sender; `shared` or unset searches across peers).
- **Commits, offline queue & non-main contexts**: The server commits at **20,000 pending tokens** by default plus its idle policy (`memory.session_auto_commit.enabled=true`); the plugin also commits before compression and at session end (reset/branch/resume end the old session). Retryable writes enter a profile-specific offline queue under `$HERMES_HOME/openviking/` (at-least-once delivery). Cron, subagent, and flush contexts can recall and invoke MCP tools (including writes) while skipping automatic capture, commits, and native context mirroring.
- **Tools & Quick Local**: The server provides all tools over HTTP MCP (`mcp__openviking__search`, `mcp__openviking__remember`, `mcp__openviking__add_skill`, `mcp__openviking__session_history`, etc.) using the configured agent peer across platforms; client-side delete restrictions and local file/directory packaging are removed. For Quick Local, startup writes queue for the next session; run `/reload-mcp` if a CLI session opens before the server is ready, and rerun setup if the local port changes. See the [Hermes OpenViking plugin guide](https://hermes-agent.nousresearch.com/docs/plugins/openviking) for model support and server controls.
- **Check status & migrate to 3.0**:
  ```bash
  hermes memory status              # "available" confirms configuration, not server health
  hermes plugins update openviking
  hermes memory setup openviking    # required once after upgrading to 3.0 (including Quick Local)
  ```
  **Rerun setup once after upgrading** (including Quick Local) to write `mcp_servers.openviking`, then restart Hermes or the gateway; otherwise OpenViking tools are unavailable and a setup notice is injected. Replace `viking_*` tool names with `mcp__openviking__*`. Automatic capture now includes the plugin's own tool calls/results, and commit thresholds are enforced server-side. `recall_full_read_limit`, `recall_resources`, `recall_request_timeout_seconds`, `recall_max_injected_chars`, and the legacy leaf score boost are retired; automatic recall draws on events, entities, preferences, experiences, resources, and skills (case/trajectory memories are no longer auto-injected, though `search` still finds them). An unset `recall_scope` now defaults to `shared`, and legacy pending-commit markers are recovered for one migration version.

## pi {#pi}

Native extension for [pi](https://github.com/earendil-works/pi) (`examples/pi-coding-agent-extension`). Requires Node.js >= 22.19.0, `npm i -g @earendil-works/pi-coding-agent`, and a running OpenViking server.

### Install and Verify

Install with the unified installer (writes to pi's auto-discovery root `~/.pi/agent/extensions/openviking` and configures `~/.openviking/ovcli.conf`; do **not** also run `pi install` on that path or the extension loads twice):

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

:::

Manual source install requires generating `shared/` via `node examples/memory-plugin-shared/sync.mjs`, copying `examples/pi-coding-agent-extension/` to `~/.pi/agent/extensions/openviking/`, and running `npm ci --prefix ~/.pi/agent/extensions/openviking --omit=dev --ignore-scripts`. Settings under `plugin.pi` in `ovcli.conf` override shared `plugin` keys.

Start `pi` and confirm the footer displays `OV ✓`. Run `/viking` for status and registered tool counts, `/viking commit` to commit immediately, or `node ~/.pi/agent/extensions/openviking/scripts/ov-memory-doctor.mjs` for diagnostics.

### Host Behavior and Seal Secrets

- **Native MCP tools**: Registers every tool returned by `/mcp` `tools/list` under the `openviking_` prefix (`openviking_find`, `openviking_read`, etc.; upgraded from `viking_*` in 0.3.x with no alias—update any `--tools` / `--exclude-tools` flags). `mcpEnabled: false` disables tools and bundled skills while keeping recall/capture active. Tool calls time out at 15s (`OPENVIKING_TIMEOUT_MS`).
- **Events & URI guard**: Captures at `turn_end`, commits at `session_before_compact` and `session_shutdown` (3s budget). Blocks `read`/`grep`/`find`/`ls`/`write`/`edit` on `viking://` paths and attaches a notice to `bash`. Supports `bypassSessionPatterns`.
- **Compaction takeover** (`takeoverEnabled` / `OPENVIKING_TAKEOVER`, default `false`): Replaces committed local history before a boundary (~30,000 tokens, keeping the last 3 user turns) with one synthetic `[OpenViking Session Context]` message (up to 3,000 tokens) in pi's `context` hook, preserving prompt caching and falling back fail-open to pi's full history or native compaction on error.
- **Seal secrets**: Requires OpenViking server >= 0.5.7. Set `sealSecrets` (`OPENVIKING_SEAL_SECRETS`, default `false`) to mask known secrets in user input and tool results, and `enrollToolSecrets` (`OPENVIKING_ENROLL_TOOL_SECRETS`, default `false`) to also enroll new secrets from tool results. Neither can be set in workspace config files; both fail closed if sealing/resolving fails and do not cover system prompts, skill/template text, recall blocks, compaction summaries, or earlier history.

## LangChain / LangGraph {#langchain-langgraph}

Standalone Python integration package for OpenViking HTTP deployments.

```bash
pip install langchain-openviking                 # LangChain adapters
pip install "langchain-openviking[langgraph]"    # LangGraph middleware support
```

> **Migration notice:** Starting with the server release after v0.5.0, the legacy `openviking.integrations.langchain` namespace is removed without a compatibility shim (v0.5.0 still includes it). Install `langchain-openviking` and import from `langchain_openviking`; see [Upgrade & Migration](../../operate/deployment/upgrade.md).

### Adapter Chooser

| Need | Adapter |
|---|---|
| RAG retrieval | `OpenVikingRetriever` |
| Wrap a runnable with recall + capture + commit | `with_openviking_context()` |
| Agent-callable tools (`viking_find`, `viking_search`, …) | `create_openviking_tools()` |
| Durable cross-thread key-value & semantic store | `OpenVikingStore` |
| LangGraph context injection & post-agent capture middleware | `OpenVikingContextMiddleware` |
| LangChain chat message history | `OpenVikingChatMessageHistory` |
| Custom lifecycle message recording with partial-write recovery | `OpenVikingSessionRecorder` |

When `url` is omitted, adapters fall back to OpenViking CLI HTTP settings.

### Quick Examples

```python
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableLambda
from langchain_openviking import (
    OpenVikingContextMiddleware,
    OpenVikingPartialWriteError,
    OpenVikingRetriever,
    OpenVikingSessionRecorder,
    OpenVikingStore,
    create_openviking_tools,
    with_openviking_context,
)

# 1. Retriever and tools
retriever = OpenVikingRetriever(url="http://localhost:1933", api_key="...")
docs = retriever.invoke("What did the user decide about deployment?")
tools = create_openviking_tools(url="http://localhost:1933", profile="agent")

# 2. Context-wrapped runnable (prefer `with` / `async with`; compose LCEL inside it)
with with_openviking_context(
    RunnableLambda(lambda msgs: AIMessage(content="...")),
    url="http://localhost:1933",
    api_key="...",
    actor_peer_id="assistant-a",
) as chain:
    result = chain.invoke(
        [HumanMessage(content="Remember that I prefer short answers")],
        config={"configurable": {"session_id": "support-thread-1", "peer_id": "assistant-a"}},
    )

# 3. LangGraph Store (None deletes; supports nested eq/ne/gt/gte/lt/lte/in filters & index=["items[*].text"])
with OpenVikingStore(url="http://localhost:1933", api_key="...") as store:
    store.put(("users", "ada"), "preferences", {"color": "azure"})
    items = store.search(("users",), query="azure", limit=3)
    store.put(("users", "ada"), "preferences", None)

# 4. LangGraph middleware with runtime actor-peer scoping
middleware = OpenVikingContextMiddleware(
    url="http://localhost:1933",
    api_key="user-api-key",
    capture_on_after_agent=True,
    actor_peer_resolver=lambda _state, rt: (rt.context or {}).get("actor_peer_id"),
)

# 5. Session recorder with partial-write retry
recorder = OpenVikingSessionRecorder(url="http://localhost:1933", api_key="...")
try:
    recorder.record("support-thread-1", [HumanMessage(content="Hello")], peer_id="assistant-a")
except OpenVikingPartialWriteError as exc:
    recorder.record("support-thread-1", [HumanMessage(content="Hello")][exc.input_messages_consumed :], peer_id="assistant-a")
recorder.flush("support-thread-1")
recorder.close()
```

### Async, Peer Isolation, and Runtime Notes

- **Async & cleanup**: Every adapter provides native async methods (`ainvoke`, `aget_messages`, `arecord`, `aflush`, `aclose`). URL-based adapters manage one HTTP client per event loop; release owned clients with `await adapter.aclose()` (never call sync `close()` inside an active loop or after async recorder operations). Caller-injected `AsyncHTTPClient` instances are bound to one event loop and remain caller-owned. On `asyncio.CancelledError` or timeout during `arecord()`, inspect confirmed progress with `get_openviking_cancellation_progress()`.
- **Peer identity**: `actor_peer_id` scopes filesystem and retrieval reads; `peer_id` attributes captured messages. In `OpenVikingContextMiddleware`, resolve `actor_peer_resolver` (and `peer_id_resolver` when matching attribution is needed) only from authenticated server-owned runtime context—never from model state or client-controlled fields. Account and user remain bound to the API key. Custom injected clients using request-scoped peers must set `supports_request_actor_peer = True`.
- **Middleware prompt caching**: Recalled context is prepended to a copy of the current user message and checkpointed in graph state (up to 500 entries per session/peer scope) so replayed prefixes stay stable across turns and restarts.
- **Runnable examples**: See [`integrations/frameworks/langchain/examples/`](https://github.com/volcengine/OpenViking/tree/main/integrations/frameworks/langchain/examples) (includes credential-free in-memory `quick_app.py` demos and `live_app.py`).

## Community Plugins {#community-plugins}

### AstrBot Plugin

[AstrBot](https://github.com/AstrBotDevs/AstrBot) is a multi-platform IM bot framework (QQ, Telegram, Discord, Lark, and 20+ platforms).

- **Source**: [`astrbot_plugin_openviking_memory`](https://github.com/t0saki/astrbot_plugin_openviking_memory) (requires AstrBot >= 4.23.1).
- **Install**: Search **OpenViking Memory** in AstrBot WebUI Plugin Marketplace, or install from `https://github.com/t0saki/astrbot_plugin_openviking_memory.git`.
- **Highlights**: Hook-based auto-recall and auto-capture, automatic commit by message count / token threshold / idle timeout, initial venue history backfill, and `self_scope=global` (shared bot identity, User key) vs `self_scope=venue` (separate user per group/DM, requires Admin key).

### Open WebUI Tool Server

[Open WebUI](https://github.com/open-webui/open-webui) integration at [`examples/openwebui-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openwebui-plugin): a standalone FastAPI server (`python -m openviking_openwebui`) exposing curated OpenViking endpoints (`ov_search`, `ov_rule_search`, `ov_recall_memories`, `ov_add_memory`, `ov_list_memories`, `ov_read_resource`, `ov_add_resource`, `ov_session_status`; no delete tool) as native OpenAPI tools.

### More Examples

The [`examples/`](https://github.com/volcengine/OpenViking/tree/main/examples) directory also provides deployment and operational samples including Grafana dashboards, Kubernetes Helm charts, multi-tenant setups, snapshot workflows, and SDK snippets.
