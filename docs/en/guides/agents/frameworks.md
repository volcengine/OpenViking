---
description: Integrate OpenViking with OpenClaw, Hermes Agent, pi, LangChain / LangGraph, and community plugins such as AstrBot and Open WebUI.
---

# Agent Frameworks & Extensions

This guide covers agent frameworks and standalone extensions that have their own lifecycle, plugin format, or SDK integration rather than using the hook-script coding-agent wrapper.

## OpenClaw {#openclaw}

> **Alternative:** You can connect OpenClaw through [OpenViking Gateway](../gateway/overview.md) with no plugin installed—turn the plugin off, point the model Base URL at the gateway, and supply a gateway key (requires a provider API key on the upstream; subscription logins cannot use the gateway). See [Connect Clients](../gateway/connect-clients.md).

Source: [`examples/openclaw-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin). Requires Node.js >= 22, OpenClaw >= 2026.5.27, and a running OpenViking server (see [Self-Hosted Deployment](../../operate/deployment/self-hosted.md)).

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

If ClawHub is unavailable, install via npm helper: `npm install -g openclaw-openviking-setup-helper && ov-install --base-url https://openviking.example.com` (supports `--workdir`, `--plugin-version`, `--api-key`, `--peer-role`, `--uninstall`; see [INSTALL.md](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL.md)).

Verify registration, server connectivity, and `contextEngine` ownership:

```bash
openclaw openviking status --json
openclaw config get plugins.slots.contextEngine   # expect: openviking
```

Uninstall using [`uninstall-openclaw-plugin.sh`](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/upgrade_scripts/uninstall-openclaw-plugin.sh).

### Memory Scope (`peer_role`) and Context Engine

Set `--peer-role` during setup (or under `plugins.entries.openviking.config`):

| `peer_role` | Memory Layout | Use Case |
|---|---|---|
| `none` (default) | `viking://user/<user_id>/memories/...` | All conversations share user-level memory |
| `assistant` | `viking://user/<user_id>/peers/<assistant_id>/memories/...` | Human as OpenViking user; separate memory per assistant (`main`, `research`, …) |
| `sender` | `viking://user/<user_id>/peers/<sender_id>/memories/...` | Agent as OpenViking user; separate memory per human sender (legacy `person` maps to `sender`) |

Key lifecycle details:

- **Context assembly (`assemble()`)**: Builds `[Session History Summary]` from `latest_archive_overview` plus active OV messages, with Session Context Guide and user profile in `systemPromptAddition`. When granted `plugins.entries.openviking.hooks.allowConversationAccess` (written by `setup`), `before_prompt_build` recalls once per turn as `prependContext` so prompt-cache prefixes remain stable; without it, recall appends to `systemPromptAddition`. Falls back to host messages if OV is unavailable.
- **Capture & compaction**: `ingest()` / `ingestBatch()` are no-ops; completed turns are captured in `afterTurn` (and `commitTurn` on OpenClaw >= 2026.9.3). Async commit triggers when `pending_tokens >= tokenBudget * commitTokenThresholdRatio` (default `0.5`, retaining the latest `10` messages). With `ownsCompaction: true`, `compact()` commits with `wait=true` and retention `0`, then returns the archive overview as the summary. Note that a session commit is distinct from a resource [snapshot commit](../features/snapshots.md).
- **Config keys** (`plugins.entries.openviking.config`): `baseUrl` (`http://127.0.0.1:1933`), `apiKey`, `peer_role` (`none`), `peer_prefix`, and `autoRecallTimeoutMs` (`5000`, clamped `1000–300000`). Legacy `agentExperience` schema fields remain accepted for compatibility but are not consumed by the active recall path, which uses `searchContext` and general `autoRecall` / `recallLimit` settings.

## Hermes {#hermes}

> **Alternative:** You can also connect Hermes through [OpenViking Gateway](../gateway/overview.md) instead of installing the plugin; see [Connect Clients](../gateway/connect-clients.md).

Use OpenViking for long-term memory in [Hermes Agent](https://hermes-agent.nousresearch.com/).

### Install and Setup

Run inside the target Hermes profile (skip `hermes plugins install` if your Hermes release still ships the built-in OpenViking provider, which omits Quick Local):

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
hermes
```

During setup:

1. **Memory mode**: Choose **Personal Agent** (recalls common memory plus the current sender's memory) or **Shared Agent** (shares conversation history per group/thread and recalls all senders under the same OpenViking user).
2. **Connection**:
   - **OpenViking Managed Service**: choose **Volcengine** or **BytePlus** and enter your API key (see [Cloud Providers](../../operate/deployment/cloud-providers.md); older plugin releases use **Custom** for BytePlus).
   - **Custom**: enter your self-hosted URL and credentials, or link an existing `ovcli.conf`.
   - **Quick Local**: installs a local OpenViking server and embedding model while reusing your supported Hermes LLM for memory extraction. The local server stays running after Hermes exits.

The external plugin requests commits at 20,000 pending tokens by default, at session end, and on session switch. Check status and update with:

```bash
hermes memory status              # "available" confirms configuration, not server health
hermes plugins update openviking  # restart Hermes/gateway afterward
```

See the [Hermes OpenViking plugin guide](https://hermes-agent.nousresearch.com/docs/plugins/openviking) for Quick Local runtime controls and model support.

## pi {#pi}

Native extension for [pi](https://github.com/earendil-works/pi) (`examples/pi-coding-agent-extension`). Requires Node.js >= 22.19.0, `npm i -g @earendil-works/pi-coding-agent`, and a running OpenViking server.

### Install and Verify

Install with the unified installer (writes to pi's auto-discovery root `~/.pi/agent/extensions/openviking` and configures `~/.openviking/ovcli.conf`; do **not** also run `pi install` on that path or the extension loads twice):

```bash
curl -fsSL https://openviking.ai/install | bash
```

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

> **Note:** **ZCode**, **Kimi Code**, and **Antigravity** are now officially maintained under [Coding Agents](./coding-agents.md) ([ZCode](./coding-agents.md#zcode), [Kimi Code](./coding-agents.md#kimicode), [Antigravity](./coding-agents.md#antigravity)).

### AstrBot Plugin

[AstrBot](https://github.com/AstrBotDevs/AstrBot) is a multi-platform IM bot framework (QQ, Telegram, Discord, Lark, and 20+ platforms).

- **Source**: [`astrbot_plugin_openviking_memory`](https://github.com/t0saki/astrbot_plugin_openviking_memory) (requires AstrBot >= 4.23.1).
- **Install**: Search **OpenViking Memory** in AstrBot WebUI Plugin Marketplace, or install from `https://github.com/t0saki/astrbot_plugin_openviking_memory.git`.
- **Highlights**: Hook-based auto-recall and auto-capture, automatic commit by message count / token threshold / idle timeout, initial venue history backfill, and `self_scope=global` (shared bot identity, User key) vs `self_scope=venue` (separate user per group/DM, requires Admin key).

### Open WebUI Tool Server

[Open WebUI](https://github.com/open-webui/open-webui) integration at [`examples/openwebui-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openwebui-plugin): a standalone FastAPI server (`python -m openviking_openwebui`) exposing curated OpenViking endpoints (`ov_search`, `ov_rule_search`, `ov_recall_memories`, `ov_add_memory`, `ov_list_memories`, `ov_read_resource`, `ov_add_resource`, `ov_session_status`; no delete tool) as native OpenAPI tools.

### More Examples

The [`examples/`](https://github.com/volcengine/OpenViking/tree/main/examples) directory also provides deployment and operational samples including Grafana dashboards, Kubernetes Helm charts, multi-tenant setups, snapshot workflows, and SDK snippets.
