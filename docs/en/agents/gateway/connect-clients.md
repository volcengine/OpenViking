---
description: Connect Claude Code, Codex, chat apps, and SDKs to OpenViking Gateway, configure built-in OpenViking tools, and manage long-conversation compaction.
---

# Connect clients & built-in tools

Every client needs three things to use OpenViking Gateway: the **gateway address** (`<server>/gateway`), a **gateway key** (`ovgw_…`, or a user's OpenViking API key when `openviking_keys: true` is enabled), and an enabled **upstream** bound to that key speaking the client's API and model.

Two rules apply to all clients:
- Direct subscription logins are rejected; configure an API-key upstream or a subscription proxy (such as [CLIProxyAPI](#codex-cli) for Codex).
- OpenAI **Responses** clients must send full history with `store: false` on every turn.

## Client settings at a glance {#client-settings}

Replace `https://ov.example.com/gateway` with your gateway address (shown on Studio's **Connect** tab). Anthropic clients omit `/v1`; OpenAI-compatible clients append `/v1`; Ark SDKs append `/api/v3` or `/api/compatible`.

| Client | Upstream protocol | Base URL | Conversation recognition |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/gateway` | Claude Code session header |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/gateway/v1` | Codex session header |
| [Chat clients & SDKs](#chat-clients-and-sdks) | Chat Completions (or matching API) | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session` (recommended) |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session` header |
| [OpenCode](#opencode-pi-dsh) | Any of the three | `https://ov.example.com/gateway/v1` | OpenCode session header |
| [pi / DSH](#opencode-pi-dsh) | Any of the three | `…/gateway/v1` (Anthropic: `…/gateway`) | Session header on Responses; else reply history |
| [OpenClaw & Hermes](#openclaw-and-hermes) | Chat Completions or Anthropic | `…/gateway/v1` (Anthropic: `…/gateway`) | Reply history; Hermes supports `session_affinity_header` |
| [Ark / ModelArk SDKs](#ark-sdks) | Any of the three | `…/gateway/api/v3` or `…/gateway/api/compatible` | Depends on client headers |

## Common request headers {#common-headers}

All `X-OpenViking-*` headers are stripped before forwarding to the provider.

### Bring your own provider key {#bring-your-own-provider-key}

When an upstream is configured with **Each client sends its own key** (`auth_mode: passthrough`), keep the gateway key in the client's API key field and send the provider key in `X-OpenViking-Upstream-Key` on every request (missing header returns `401 upstream_key_missing`).

### Override context profile settings {#override-profile-settings}

When **Let clients override settings** is on in the profile (default), a client can override profile fields for a **new conversation** using a JSON object in `X-OpenViking-Context`, e.g. `{"recall":false}` or `{"disabled_tools":["rm","mv"]}`. Overrides can only narrow tools (never enable tools withheld by the profile) and cannot change `name`, `client_overrides`, `seal_secrets`, or `enroll_tool_secrets`. See [Client overrides](studio-management.md#client-overrides).

### Tell memory apart by peer {#peer}

When one gateway key serves multiple counterparts (e.g., a bot serving several users), pass `X-OpenViking-Actor-Peer: <peer-id>` per request (single path segment matching letters, digits, `_`, `.`, `-`, and at most one `@`; invalid values return `400 peer_invalid`). Without the header, the key's `default_peer_id` applies if configured.

- Recall adds the peer's memories to the user's own, and saved user messages are tagged with `peer_id` (assistant replies are saved without a peer).
- By default (`recall_peer_scope: "all"`), other peers' memories may still be recalled with a small penalty and OpenViking tools are not narrowed. Set **Peer scope** to **Current peer only** (`recall_peer_scope: "actor"`, or via `X-OpenViking-Context`) so both recall and gateway OpenViking tools exclude other peers' memories.
- Peer scoping narrows recall only — it is **not** an access boundary (a key holder can pass any peer ID, and saved sessions contain all peers' messages). Issue [one key per person](studio-management.md#issue-a-key) for real isolation.

### Add custom headers per client {#add-a-header}

| Client | How to send custom headers |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | In `[model_providers.openviking]`: `http_headers = { "X-OpenViking-Context" = '{"recall":false}' }` or `env_http_headers = { "X-OpenViking-Upstream-Key" = "PROVIDER_API_KEY" }` |
| OpenAI / Anthropic SDKs | `default_headers` on the client, or `extra_headers` per request |
| Open WebUI | Add to the connection's custom headers JSON |

## Client setup guides {#client-setup}

### Claude Code {#claude-code}

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<gateway-key>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
```

- Omit `/v1` — Claude Code appends the path itself.
- `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` labels sub-agent, compaction, and background requests so the gateway skips recall and saving for them.
- The upstream must accept Claude Code's model names (empty model list, explicit list, or model aliases). Claude subscription tokens are rejected.
- If the OpenViking Claude Code plugin is also installed, the gateway [steps aside](overview.md#when-both-are-in-use); with only the OpenViking MCP server, gateway recall/saving stays active and duplicate gateway tools are skipped.

### Codex CLI {#codex-cli}

Add a provider to `~/.codex/config.toml` (top-level keys must precede any `[section]`):

```toml
model_provider = "openviking"
model = "<model>"

[model_providers.openviking]
name = "OpenViking Gateway"
base_url = "https://ov.example.com/gateway/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

```bash
export OPENVIKING_GATEWAY_KEY='<gateway-key>'
```

The bound upstream must use the **Responses** protocol. Codex attempts WebSocket first, receives HTTP 426, and falls back to HTTP automatically; `codex resume` preserves the conversation via Codex's session header.

**Using a ChatGPT subscription with Codex**: run [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) signed in to your ChatGPT account, add it in Studio as a *Generic* **Responses** upstream with one of CLIProxyAPI's API keys, and bind your Codex gateway key to it. (For other subscription services, verify their terms of service yourself.)

### Chat clients and SDKs {#chat-clients-and-sdks}

Point any OpenAI-compatible client at `https://ov.example.com/gateway/v1` with your `<gateway-key>` and an optional `X-OpenViking-Session` header:

```python
from openai import OpenAI

client = OpenAI(base_url="https://ov.example.com/gateway/v1", api_key="<gateway-key>")
reply = client.chat.completions.create(
    model="<model>",
    messages=[{"role": "user", "content": "What did we decide about the release date?"}],
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
print(reply.choices[0].message.content)
```

- When streaming Chat Completions, pass `"stream_options": {"include_usage": true}` so Studio reports usage and compaction uses accurate token counts.
- Apps embedding the gateway can send `X-OpenViking-Session-Prefix: <prefix>` (1–32 letters/digits/`_`/`-`, starting with a letter or digit; invalid values return `400 session_prefix_invalid`) so captured OpenViking sessions are named `<prefix>-<random hex>` instead of `gateway-<random hex>`. Fixed when the conversation is first saved (and retained across capture resets); never forwarded upstream.
- Point the Anthropic SDK at `https://ov.example.com/gateway`; for Responses SDKs, point at `https://ov.example.com/gateway/v1`, send full history, and set `store: false`.
- If a provider stalls mid-stream (exceeds `upstream_timeout_seconds` or drops), the gateway appends a protocol-native error event (`error` or `response.failed`) and closes cleanly (HTTP status is already `200`).

### Open WebUI {#open-webui}

1. In **Admin Panel → Settings → Connections**, add an OpenAI-compatible connection with base URL `https://ov.example.com/gateway/v1` and your gateway key.
2. Add custom headers so each chat maps to one conversation and background tasks are recognized:
   ```json
   {
     "X-OpenViking-Session": "{{CHAT_ID}}",
     "X-OpenViking-Task": "{{TASK}}"
   }
   ```
3. Set `RAG_SYSTEM_CONTEXT=true` in Open WebUI's environment so attachment retrieval stays in the system message instead of rewriting user messages.

Note: every Open WebUI user sharing one connection shares that gateway key's OpenViking user memory. If unrecognised background tasks show up as **New message**, route Open WebUI's task model outside the gateway.

### OpenCode, pi, and DSH {#opencode-pi-dsh}

- **OpenCode** (`~/.config/opencode/opencode.json`, always `baseURL: "https://ov.example.com/gateway/v1"`, export `OPENVIKING_GATEWAY_KEY`):
  ```json
  {
    "provider": {
      "openviking": {
        "npm": "@ai-sdk/openai-compatible",
        "name": "OpenViking",
        "options": {
          "baseURL": "https://ov.example.com/gateway/v1",
          "apiKey": "{env:OPENVIKING_GATEWAY_KEY}"
        },
        "models": {
          "<model>": {}
        }
      }
    }
  }
  ```
  Use `@ai-sdk/openai` for Responses and `@ai-sdk/anthropic` for Anthropic Messages.
- **pi** (`~/.pi/agent/models.json`, export `OPENVIKING_GATEWAY_KEY` and keep the leading `$`):
  ```json
  {
    "providers": {
      "openviking": {
        "baseUrl": "https://ov.example.com/gateway/v1",
        "apiKey": "$OPENVIKING_GATEWAY_KEY",
        "api": "openai-completions",
        "models": [
          {
            "id": "<model>"
          }
        ]
      }
    }
  }
  ```
  Protocol mapping: Chat Completions → `openai-completions` (`…/gateway/v1`), Responses → `openai-responses` (`…/gateway/v1`), Anthropic Messages → `anthropic-messages` (`…/gateway`, no `/v1`).
- **DSH (DeepSeek Harness)** (`~/.dsh/profiles/web/cordis.patch.yml` for `dsh web`, or `…/desktop/cordis.patch.yml` for Desktop): uses the same `api` and `baseURL` values as pi under `id: llm-pi-ai` → `config.providers.openviking` with `apiKeyEnv: OPENVIKING_GATEWAY_KEY` (declare one provider per protocol; on Desktop, set the env var in `~/.zprofile`/`~/.zshrc` or Windows `setx` and restart).

Disable any native OpenViking plugin/extension for OpenCode, pi, or DSH if you want gateway memory instead.

### OpenClaw and Hermes {#openclaw-and-hermes}

Disable the native [OpenClaw or Hermes plugin](../overview.md) first, then add the gateway as a model provider (`…/gateway/v1` for Chat Completions, `…/gateway` for Anthropic Messages):

```json5
// OpenClaw
{
  models: {
    providers: {
      openviking: {
        baseUrl: "https://ov.example.com/gateway/v1",
        api: "openai-completions",
        apiKey: "<gateway-key>",
        models: [{ id: "<model>" }],
      },
    },
  },
  agents: { defaults: { model: { primary: "openviking/<model>" } } },
}
```

```yaml
# Hermes profile config.yaml
providers:
  openviking:
    api: "https://ov.example.com/gateway/v1"
    api_key: "<gateway-key>"
    session_affinity_header: X-OpenViking-Session
```

In Hermes, always use `session_affinity_header: X-OpenViking-Session` (never put a static session ID in `extra_headers`; reserve `extra_headers` for static headers like `X-OpenViking-Actor-Peer`). The gateway automatically skips their background prompts (heartbeat, memory flush, skill review, cron, sub-agent wake-ups).

### Volcano Engine Ark and BytePlus ModelArk SDKs {#ark-sdks}

Replace only the base URL and API key — the gateway accepts Ark's native paths (`/api/v3/chat/completions`, `/api/v3/responses`, `/api/v3/models`, `/api/compatible/v1/messages`):

| Original address | Gateway address |
| --- | --- |
| `https://ark.cn-beijing.volces.com/api/v3` or `https://ark.ap-southeast.bytepluses.com/api/v3` | `https://ov.example.com/gateway/api/v3` |
| `https://ark.cn-beijing.volces.com/api/compatible` (Anthropic-compatible) | `https://ov.example.com/gateway/api/compatible` |

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/gateway/api/v3", api_key="<gateway-key>")
```

## Verify connection and conversation recognition {#conversation-recognition}

Send two messages in one chat, then inspect Studio's **Requests** tab: both should show **New message**, status `200`, the same **Conversation**, and **Saving** = **On**.

To map a request to its conversation (scoped per OpenViking user and per API protocol), the gateway checks headers in priority order:

1. `X-OpenViking-Session`
2. `thread-id`
3. `x-claude-code-session-id` (Claude Code)
4. `x-opencode-session-id` (OpenCode)
5. `x-deepseek-harness-session-id` (DSH built-in DeepSeek provider)
6. `Ark-Agent-Session-Id` (managed agent runtimes sending it on each model call of an agent session)
7. `x-session-id`
8. `session-id` (Codex CLI, pi over Responses)
9. `session_id` (DSH over Responses; proxies like nginx need `underscores_in_headers on`)

If none is present, the gateway matches the latest assistant reply against previous conversations (exact single match required). Retries, regenerations, and identical histories can be ambiguous, so send `X-OpenViking-Session` whenever possible.

## Built-in OpenViking tools {#openviking-tools}

When **OpenViking tools** is enabled in the context profile and **Allow OpenViking tools** is on for the upstream (both on by default), the model can actively search, read, write, and import OpenViking data during a reply — even for plain chat apps or SDK scripts with no tools or MCP support.

![One reply with OpenViking tools executed inside the gateway loop](/gateway/tool-loop.en.svg)

The gateway intercepts `openviking_*` calls, runs them with the user's OpenViking API key, feeds results back to the model until it finishes, and replays those rounds unchanged on future turns (preserving prompt caching). Client tools (like Bash) still pass through to the client unchanged.

### Available tools, notices, and controls {#choose-tools}

The tool list comes directly from your OpenViking server's MCP tools (prefixed `openviking_`), grouped by capability:

- **Search & history**: `find`, `search`, `grep`, `glob`, `session_history`
- **Browse & read**: `list`, `tree`, `read`
- **Write & import**: `remember`, `write`, `edit`, `add_resource`, `add_skill`
- **Files**: `rm`, `mv` (plus `download`, which returns a one-time `curl` command requiring a client shell tool)

> **Warning**: Selected tools execute **without client permission prompts**, including write/delete tools (`rm`, `mv`). New profiles select every tool by default (~3,500 input tokens for the full set). Uncheck unnecessary or destructive tools in **Profiles → OpenViking tools** (especially `rm` and `mv` for chat apps; legacy profiles with `forget` in `disabled_tools` automatically disable both `rm` and `mv` after upgrade, and Studio lets you enable them independently). If you need per-call user approval, use an [agent plugin](../overview.md) or [MCP](../mcp.md).

Note for `root` in Studio: OpenViking does not accept root keys for tool discovery; issue at least one gateway key in the account (or sign in as a user/account admin) so Studio can load the tool list.

With **Show tool calls** on (default), users see a one-line notice per call (never shown to the model or saved to OpenViking), ending with `done`, `failed`, or `skipped`:

```text
> OpenViking find: "the release date we agreed on" — done
> OpenViking read: viking://user/alice/memories/release.md — done
```

### Client requirements and skip reasons {#client-requirements}

Clients must send the full conversation history every turn: full `messages` for Chat Completions and Anthropic Messages (with thinking/signature blocks intact), and `store: false` with full `input` + returned `output` (no `item_reference`, `previous_response_id`, `conversation`, or `background`) for Responses. If a code-execution client (like Codex's `exec`) tries to invoke `tools.openviking_*` inside code, the gateway instructs the model once to call the `openviking_*` tool directly instead.

Whether a conversation receives tools is decided on its first eligible request (fixed thereafter, except switching off if the client later exposes its own OpenViking tools). Expanded records on **Requests** show `tool_skip_reason` when omitted:

| Skip reason (`tool_skip_reason`) | Meaning |
| --- | --- |
| `tools_require_full_history` | Responses request lacked `store: false` or full input history. |
| `upstream_tools_disabled` | Upstream has **Allow OpenViking tools** disabled (takes effect immediately). |
| `tools_multiple_choices` / `tools_structured_output` | Request asked for `n > 1` or structured output (`response_format` / `text.format` / `output_config.format`). |
| `tools_non_function` / `tools_forced_choice` | Non-function Chat Completions tool, or `tool_choice` other than `auto`/`none`. |
| `deepseek_reasoning_history_required` | DeepSeek thinking is on and earlier reasoning is missing; enable **Restore reasoning** on the upstream or disable thinking. |
| `tool_name_collision` | Client already provides OpenViking tools (MCP server name or suffixed tool contains `openviking`, prefixed tool mentions `viking://`, or exact tool name collision). |
| `tools_unavailable` / `tools_not_selected_at_session_start` | Tool list failed to load (retries next eligible request, max every 30 s) or zero tools were selected. |

### Import files and skills {#import-files-and-skills}

When `add_resource` / `add_skill` are enabled:
- **URLs**: imported directly.
- **Local files via client shell tool** (`bash`, `shell`, `exec_command`, `terminal`, `run_command`): tool returns a one-time upload link under `<public_url>/gateway/uploads` (and `download` uses `/gateway/downloads`). Configure `public_url` to a client-reachable address, or set `mcp_file_links: direct` with server `OPENVIKING_PUBLIC_BASE_URL`. Uploads obey `max_body_bytes` (default 256 MiB).
- **Message attachments**: embedded `base64` / `text` in Chat Completions `file.file_data`, Responses `input_file`, and Anthropic `document.source` (or extracted text from Open WebUI) can be imported without a shell tool. Remote attachment URLs and provider file IDs are not fetched.

### Tool limits and failure handling {#tool-limits}

Under **Profiles → OpenViking tools → Advanced settings** (empty = unlimited):

| Limit | Default | When reached |
| --- | --- | --- |
| **Rounds per request** / **Token budget** | Unlimited | Refuses further OpenViking calls; model finishes with existing results and client tools. (Token budget counts only extra tool rounds/output, not billing.) |
| **Time limit per call** | 30 s | Single call returns an error to the model. |
| **Result size** | 65,536 bytes | Tool output is truncated. |
| **Total time** | Unlimited | Fails the request (`504 tool_loop_timeout` / stream error). Set this if clients send non-streaming requests, which keep running after client disconnect. |

Single tool failures are returned to the model so it can continue. The overall reply fails (`hidden_tool_loop_failed`) only if a follow-up upstream call fails, the model repeatedly calls unavailable/refused tools, or **Total time** / `upstream_timeout_seconds` expires — returning a stream error event (`error` / `response.failed`, type `upstream_*` or `gateway_tool_error`), the upstream's error (non-streaming rejection), `504`, or `502` JSON. Retried tool calls reuse the first call's result; interrupted writes are never auto-retried.

## Long conversations and compaction {#long-conversations}

Compaction (on by default under **Profiles → Long conversations**) summarizes earlier history once estimated usage (previous provider usage + new messages) reaches **Compact at** (`0.9` of context window) on a new user message or tool step. Housekeeping, sub-agent, token-count requests, and internal OpenViking tool rounds do not trigger compaction.

| Setting | Default | Purpose |
| --- | --- | --- |
| **Compaction** | On | Replace earlier history with a summary near the context limit. |
| **Compact at** | `0.9` | Fraction of context window triggering compaction. |
| **Summary length** | `8,000` tokens | Max summary tokens (gateway adds 16,000 tokens headroom — or the client's thinking budget — for reasoning models). |
| **Default context window** | Unset (`1,000,000` assumed) | Fallback window for models not listed on the upstream. |
| **Agent-managed context windows** | Off | Experimental: lets the model reset its own context window. |

### Set the model context window {#context-window}

The gateway resolves a model's context window in order: (1) upstream **Models → Context windows** (matched by the post-alias upstream model name, immediate effect), (2) profile **Default context window** (new conversations only), (3) `1,000,000` tokens. **Always configure the real window for models smaller than 1M tokens** so compaction fires before the provider rejects the request. Verify on **Requests** → expanded **Context window** line (`About X of N tokens`).

### How compaction works and finding what was cut {#how-compaction-works}

The gateway sends one extra non-streaming request to the same upstream and model (keeping system prompt, tools, and thinking intact to hit the prompt cache; timeout `summary_timeout_seconds`, default `600` s). On a new user message, the cut falls right before that message; on a tool step, right after the latest tool result. **Nothing before the cut is kept verbatim** (protecting Claude thinking signatures), while the opening gateway note, soul, and user profile are carried into the summary message. Each compaction costs one extra billed call and one cache miss.

When **Save conversations** is on, history before a mid-turn cut is saved immediately, and the summary includes lookup instructions:
- **With `openviking_session_history`** (servers providing `session_history`): searches exact strings across the conversation's sessions (current + up to 5 prior sessions automatically populated when `session` is omitted), appending a warning if unsaved messages preceded the cut. Results per window are capped at `max(20% of window, 8,000 tokens)`. Upgrade the gateway before or alongside an OpenViking server adding `session_history` (or uncheck `session_history` until upgraded).
- **Without `session_history`**: provides `openviking_grep` + `openviking_read` instructions for `viking://user/<user_id>/sessions/<session_id>/`.

### Compaction failures and side effects {#compaction-failures}

If summary generation fails (timeout, HTTP error, tool call, empty, or cut off), the gateway forwards the full history, flags `compaction_failed`, and backs off compaction for that conversation for **60 seconds** (`backoff`). Exception: `still_over_threshold` keeps the written summary while still backing off 60 s. See [Troubleshooting](operations.md#cache-compaction-and-degraded) for every reason code.

Side effects to keep in mind:
- **Working Memory**: on OpenViking 0.5.0+, gateway commits pass `enable_working_memory=false` (unless delegated via `openviking_auto_commit: true`).
- **Recall budget resets**: **Budget per context window** starts fresh after each compaction.
- **Request size limit**: clients keep sending full history; sessions exceeding `max_body_bytes` (default 256 MiB) get HTTP 413.

### Experimental: agent-managed context windows {#agent-managed-context-windows}

Enable **Agent-managed context windows** (under **Profiles → Long conversations**, requires OpenViking tools) to let the model decide when to start a fresh window using two gateway-injected tools:
- `openviking_new_context(reason, notes, next_steps)`: replaces history with a structured hand-off header (must be called alone in its round; saves prior history immediately; costs one cache miss and no summary call).
- `openviking_context_remaining()`: returns window number, estimated used/remaining tokens, turns, elapsed time, and a recommendation.

The gateway appends `[context-status]` lines after user messages, sends a one-time soft reminder at **Soft reminder at** (`0.7`), and repeats a hard reminder at **Hard reminder at** (`0.85`). Standard compaction remains the fallback if enabled.

## Next steps {#next-steps}

- [Manage in Studio](studio-management.md): configure upstreams, profiles, keys, and inspect request logs.
- [Operations & troubleshooting](operations.md): fix connection, tool, or compaction errors.
- [Gateway configuration reference](../../reference/config/gateway.md) for all profile fields and limits.
