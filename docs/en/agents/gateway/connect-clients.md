---
description: Connect Claude Code, Codex, Gemini SDKs, chat apps, and other SDKs to OpenViking Gateway, configure built-in OpenViking tools, and manage long-conversation compaction.
---

# Connect clients & built-in tools

Every client needs three things: the **gateway address** (`<server>/gateway`), a **gateway key** (`ovgw_…`, or a user's OpenViking API key if `openviking_keys: true`), and an enabled **upstream** speaking the client's API and model.

Direct subscription logins are rejected (use an API-key upstream or proxy such as CLIProxyAPI for Codex). OpenAI **Responses** clients can send full history or continue a stored reply; see [Responses API](#responses-history). For Google's API, see [Gemini Interactions API](#gemini-interactions).

## Client settings at a glance {#client-settings}

Copy ready-to-use snippets from Studio's **Connect** tab. Anthropic clients and Google GenAI SDKs omit `/v1`; OpenAI-compatible clients add `/v1`; Ark SDKs add `/api/v3` or `/api/compatible`.

| Client | Protocol | Base URL | Conversation recognition |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/gateway` | Claude Code session header |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/gateway/v1` | Codex session header |
| [Chat clients / SDKs](#chat-clients-and-sdks) | Matching API | `…/gateway/v1` (Anthropic: `…/gateway`) | `X-OpenViking-Session` (recommended) |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/gateway/v1` | `X-OpenViking-Session` |
| [OpenCode / pi / DSH](#opencode-pi-dsh) | Chat / Responses / Anthropic | `…/gateway/v1` (Anthropic: `…/gateway`) | Session header or reply history |
| [OpenClaw / Hermes](#openclaw-and-hermes) | Chat / Anthropic | `…/gateway/v1` (Anthropic: `…/gateway`) | Reply history / `session_affinity_header` |
| [Ark / ModelArk SDKs](#ark-sdks) | Chat / Responses / Anthropic | `…/gateway/api/v3` or `…/gateway/api/compatible` | Client headers |
| [Gemini SDKs](#gemini-sdks) | Gemini Interactions | `https://ov.example.com/gateway` (Vercel AI SDK: `…/gateway/v1beta`) | `X-OpenViking-Session` (recommended) |

## Common request headers {#common-headers}

All `X-OpenViking-*` headers are stripped before forwarding upstream.

### Bring your own provider key {#bring-your-own-provider-key}

On `auth_mode: passthrough` upstreams, keep the gateway key in the client's API key field and pass `X-OpenViking-Upstream-Key: <provider-key>` on every request (missing returns `401 upstream_key_missing`).

### Override context profile settings {#override-profile-settings}

On a new conversation's first request, send `X-OpenViking-Context: {"recall":false,"disabled_tools":["rm","mv"]}` to override allowed fields (tools and limits can only narrow; sealing cannot be changed; see [Client overrides](studio-management.md#client-overrides)).

### Tell memory apart by peer {#peer}

When one key serves multiple counterparts, pass `X-OpenViking-Actor-Peer: <peer-id>` (single valid segment; invalid returns `400 peer_invalid`; falls back to `default_peer_id`). Recall includes that peer's memory and user messages tag `peer_id`; set `recall_peer_scope: "actor"` to exclude other peers. **Note**: peer scoping narrows recall only — issue [one key per person](studio-management.md#issue-a-key) for hard isolation.

### Add custom headers per client {#add-a-header}

| Client | Configuration |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | `http_headers` or `env_http_headers` under `[model_providers.openviking]` |
| OpenAI / Anthropic SDKs | Client `default_headers` or per-call `extra_headers` |
| Open WebUI | Custom headers JSON on the connection |

## Client setup guides {#client-setup}

### Claude Code {#claude-code}

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/gateway
export ANTHROPIC_AUTH_TOKEN='<gateway-key>'
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1
```

Omit `/v1`; `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1` skips recall/saving on sub-agent and compaction calls. If the native Claude Code plugin is installed, the gateway [steps aside](overview.md#when-both-are-in-use).

### Codex CLI {#codex-cli}

Configure a **Responses** provider in `~/.codex/config.toml` (top-level keys before `[section]` headers) and export `OPENVIKING_GATEWAY_KEY`:

```toml
model_provider = "openviking"
model = "<model>"

[model_providers.openviking]
name = "OpenViking Gateway"
base_url = "https://ov.example.com/gateway/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

Codex tries WebSocket (HTTP 426) and falls back to HTTP automatically. For ChatGPT subscriptions, add [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) as a *Generic* **Responses** upstream.

### Chat clients and SDKs {#chat-clients-and-sdks}

```python
from openai import OpenAI

client = OpenAI(base_url="https://ov.example.com/gateway/v1", api_key="<gateway-key>")
reply = client.chat.completions.create(
    model="<model>",
    messages=[{"role": "user", "content": "What did we decide about the release date?"}],
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
```

- Pass `"stream_options": {"include_usage": true}` on streaming Chat Completions; Responses accepts [full history or `previous_response_id`](#responses-history); Anthropic uses `…/gateway`.
- Embedded apps can send `X-OpenViking-Session-Prefix: <prefix>` (1–32 alnum/`_`/`-`) to customize saved session prefixes.
- Mid-stream provider drops or timeouts emit a protocol-native error event (`error` / `response.failed`) before closing the stream.

### Open WebUI {#open-webui}

Add an OpenAI-compatible connection (`https://ov.example.com/gateway/v1` + gateway key) in **Admin Panel → Settings → Connections**, set custom headers `{"X-OpenViking-Session":"{{CHAT_ID}}","X-OpenViking-Task":"{{TASK}}"}`, and set env `RAG_SYSTEM_CONTEXT=true` (users sharing one connection share memory).

### OpenCode, pi, and DSH {#opencode-pi-dsh}

Disable any native OpenViking plugin, export `OPENVIKING_GATEWAY_KEY`, and add an `openviking` provider (copy snippets from Studio's **Connect** tab):
- **OpenCode** (`~/.config/opencode/opencode.json`): `baseURL: "https://ov.example.com/gateway/v1"`, `apiKey: "{env:OPENVIKING_GATEWAY_KEY}"`, `npm`: `@ai-sdk/openai-compatible`, `@ai-sdk/openai` (Responses), or `@ai-sdk/anthropic`.
- **pi** (`~/.pi/agent/models.json`): `apiKey: "$OPENVIKING_GATEWAY_KEY"`, `api`: `openai-completions` / `openai-responses` (`…/gateway/v1`) or `anthropic-messages` (`…/gateway`).
- **DSH** (`cordis.patch.yml`): same `api`/`baseURL` as pi under `llm-pi-ai → providers.openviking` with `apiKeyEnv: OPENVIKING_GATEWAY_KEY`.

### OpenClaw and Hermes {#openclaw-and-hermes}

Disable native plugins first (the gateway auto-skips heartbeat, cron, and sub-agent wake-ups):
- **OpenClaw**: add `models.providers.openviking` (`baseUrl`, `api`, `apiKey`) and set `agents.defaults.model.primary` to `openviking/<model>`.
- **Hermes** (`config.yaml`): set `api: "https://ov.example.com/gateway/v1"`, `api_key`, and `session_affinity_header: X-OpenViking-Session` (never hardcode a session ID in `extra_headers`).

### Volcano Engine Ark and BytePlus ModelArk SDKs {#ark-sdks}

Swap only the base URL and key — native `/api/v3/*` and `/api/compatible/v1/messages` routes work directly:

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/gateway/api/v3", api_key="<gateway-key>")
```

### Gemini SDKs {#gemini-sdks}

Use the gateway key where the SDK expects a Gemini API key, and call the Interactions API. Google's GenAI SDKs add the API version to the base URL themselves:

```python
from google import genai

client = genai.Client(
    api_key="<gateway-key>",
    http_options={"base_url": "https://ov.example.com/gateway"},
)
interaction = client.interactions.create(
    model="<model>",
    input="What did we decide about the release date?",
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
```

For the Vercel AI SDK, put the version in the base URL, `createGoogle({ baseURL: "https://ov.example.com/gateway/v1beta", apiKey: "<gateway-key>" })`, and select the model with `google.interactions("<model>")`.

## Responses API: full history or `previous_response_id` {#responses-history}

A Responses client can resend the whole conversation in `input`, or let the provider store replies and send only new input with `previous_response_id`. The request's shape decides what the gateway adds:

| Request | OpenViking context |
| --- | --- |
| Whole conversation in `input`, with any `store` value | Recall, OpenViking tools, saving, and compaction |
| `previous_response_id` naming a known reply, `store` not `false` | Recall, OpenViking tools, and saving; no compaction |
| `store: false` with `item_reference` items in `input` | Recall, saving, and compaction; no OpenViking tools |
| `conversation`, `background: true`, stored requests with `item_reference` items, or any other `previous_response_id` | None: logged as **Forwarded** |

A **known reply** is a stored reply to a request from the first two rows, made with the same gateway key, whose record has not expired. If your provider does not store replies, for example under zero data retention, send the whole conversation with `store: false`.

When a request continues a known reply:

- **Recall** searches on the new user message only. The opening context and earlier recalled memory are already with the provider and are not sent again.
- **Long conversations**: the provider holds the history, so the gateway can neither compact it nor start a new [agent-managed window](#agent-managed-context-windows). Send the whole conversation in `input` if you need either.
- **Saving**: a reply that calls client tools is saved once the next request continues it. A failed save is not backfilled, and **Resync conversation** writes only later messages, because earlier ones are not resent.

For every stored reply, with or without OpenViking context:

- **Routing**: a request naming it in `previous_response_id` goes to the upstream that produced it and never fails over. If that upstream is no longer available to the key or model, normal routing applies and the provider that receives the request decides whether it knows the ID.
- **Record**: the gateway keeps a record per reply for `response_ttl_seconds` (30 days by default); set it no shorter than the provider's own retention. A successful `DELETE /v1/responses/{id}` through the gateway removes the record too.
- **Fetching by ID**: `GET /v1/responses/{id}` returns what the provider stored. If OpenViking tools ran, that is the reply's first step, not its final answer.

## Gemini Interactions API {#gemini-interactions}

> Support follows Google's documentation and has not yet been verified against Google's service.

The gateway serves `POST /v1/interactions` and `POST /v1beta/interactions`, plus `GET`, `DELETE`, and `POST …/cancel` on `/{id}` under either version, and calls Google with the version the client used. Other Gemini API features, such as `generateContent`, the Files API, and the Live API, are not supported.

Clients send the gateway key in `x-goog-api-key` or `Authorization: Bearer`. `?key=` also works, but proxies in front of the gateway may write it to their access logs.

The request's shape decides what the gateway adds:

| Request | OpenViking context |
| --- | --- |
| Whole conversation in `input`, with any `store` value | Recall, OpenViking tools, and saving |
| `previous_interaction_id` naming a known reply, `store` not `false` | Recall on the new user message, OpenViking tools, and saving |
| `agent`, `background: true`, a reply other than text (image, audio, video, or transcription settings), or any other `previous_interaction_id` | None: logged as **Forwarded** |

[Known replies](#responses-history), and the routing, records, and fetching by ID of stored replies, work as for Responses, with `/interactions/{id}` in place of `/responses/{id}`. Set [`response_ttl_seconds`](../../reference/config/gateway.md#gateway-fields) to match how long Google keeps your interactions.

- **Image, speech, and music models**: the gateway recognizes a non-text request only by its body. A media model called with just `model` and `input` looks like a text request, and OpenViking context would be added to its prompt. Issue a separate key for such models, with a context profile that turns off recall, the user profile, `soul.md`, saving, and OpenViking tools.
- **Long conversations**: neither compaction nor [agent-managed windows](#agent-managed-context-windows) are available, even when the whole conversation is in `input`.
- **Resuming a cut-off reply**: a request with `continuation_token` gets no new recall, and if it continues a stored reply, the resumed text is not saved. With `store: false`, send `X-OpenViking-Session` so that the resent prompt keeps the OpenViking context it had before. Without a stored reply, a cut-off reply cannot be continued across OpenViking tool calls: the client gets a `tool_upstream_incomplete` error.
- **Background replies**: a streamed reply gets its record when the stream ends. If the client disconnects earlier, the reply cannot be fetched by ID through the gateway.

## Verify connection and conversation recognition {#conversation-recognition}

Send two messages in one chat and confirm Studio **Requests** shows both as `200`, under the same **Conversation**, with **Saving** = **On**. Header precedence:
`X-OpenViking-Session` → `thread-id` → `x-claude-code-session-id` → `x-opencode-session-id` → `x-deepseek-harness-session-id` → `Ark-Agent-Session-Id` → `x-session-id` → `session-id` → `session_id` (requires `underscores_in_headers on` in nginx), falling back to latest assistant reply matching. A request that continues a [known reply](#responses-history) by `previous_response_id` or `previous_interaction_id` stays in that reply's conversation, whatever its headers say.

## Built-in OpenViking tools {#openviking-tools}

![One reply with OpenViking tools executed inside the gateway loop](/gateway/tool-loop.en.svg)

With **OpenViking tools** enabled on both profile and upstream (default), the gateway runs `openviking_*` calls internally and replays rounds unchanged on later turns; client tools still pass back to the client.

### Available tools, notices, and controls {#choose-tools}

Tools mirror your OpenViking server's MCP surface (prefixed `openviking_`): `find`, `search`, `grep`, `glob`, `session_history`, `list`, `tree`, `read`, `remember`, `write`, `edit`, `add_resource`, `add_skill`, `rm`, `mv`, `download`.

> **Warning**: selected tools run **without client approval prompts** (full set ≈ 3,500 input tokens). Uncheck `rm`/`mv` for chat apps (legacy `forget` disables both); use a plugin or MCP if per-call approval is required. **Show tool calls** emits one-line notices (e.g. `> OpenViking find: "..." — done`).

### Client requirements and skip reasons {#client-requirements}

Clients must resend full history; on Responses and Gemini Interactions they can also [continue a known reply](#responses-history). Tool availability locks on the first eligible request; inspect `tool_skip_reason` in **Requests**:

| `tool_skip_reason` | Cause |
| --- | --- |
| `tools_require_full_history` | Responses request with `store: false` refers to earlier items by `item_reference`; send the items themselves |
| `upstream_tools_disabled` | Upstream disabled **Allow OpenViking tools** |
| `tools_multiple_choices` / `tools_structured_output` | `n > 1` or structured output requested |
| `tools_non_function` / `tools_forced_choice` | Non-function tool or `tool_choice` not `auto`/`none` (Gemini Interactions also accepts `validated`) |
| `tools_builtin_only` | Gemini Interactions request declares only Google's built-in tools, such as Google Search |
| `deepseek_reasoning_history_required` | DeepSeek thinking missing reasoning (enable **Restore reasoning** on upstream) |
| `tool_name_collision` | Client already exposes OpenViking tools |
| `tools_unavailable` / `tools_not_selected_at_session_start` | Tool discovery failed or zero tools selected |

### Import files and skills {#import-files-and-skills}

With `add_resource` / `add_skill` enabled: **URLs** import directly; **client shell tools** receive one-time `<public_url>/gateway/uploads` links (or `mcp_file_links: direct`); **embedded `base64`/`text` attachments** import without a shell (remote attachment URLs are not fetched; subject to `max_body_bytes`; not available on Gemini Interactions).

### Tool limits and failure handling {#tool-limits}

Configure under **Profiles → OpenViking tools → Advanced**: per-call timeout (default 30 s), result size (default 65,536 bytes), and optional rounds / token budget / total time (recommended for non-streaming clients; returns `504 tool_loop_timeout`). Single tool errors return to the model; interrupted writes never auto-retry.

## Long conversations and compaction {#long-conversations}

When estimated usage reaches **0.9** of the context window (**Compact at**), the gateway summarizes earlier turns (on by default; **Summary length** 8,000 tokens, plus 16,000 headroom for reasoning models).

### Set the model context window {#context-window}

Resolution order: (1) upstream **Models → Context windows** (immediate) → (2) profile **Default context window** → (3) fallback `1,000,000` tokens. **Always configure real windows for models under 1M** so compaction fires before provider rejection.

### How compaction works and finding what was cut {#how-compaction-works}

The gateway sends one non-streaming summary call to the same upstream/model (hitting the prompt cache; `summary_timeout_seconds` default 600 s). Pre-cut messages are replaced (preserving Claude thinking signatures) while soul and user profile stay intact. With saving enabled, pre-cut history saves immediately and the summary appends `openviking_session_history` (or `grep` + `read`) lookup guidance.

### Compaction failures and side effects {#compaction-failures}

- **Backoff**: summary failures forward full history, flag `compaction_failed`, and back off **60 s** (`still_over_threshold` keeps the summary and also backs off; see [Troubleshooting](operations.md#cache-compaction-and-degraded)).
- **Side effects**: window recall budget resets; gateway commits send `enable_working_memory=false`; client histories over `max_body_bytes` return HTTP 413.

### Experimental: agent-managed context windows {#agent-managed-context-windows}

Adds `openviking_new_context(reason, notes, next_steps)` (starts a fresh window with zero extra summary call) and `openviking_context_remaining()`, appending `[context-status]` reminders at `0.7` (soft) and `0.85` (hard).

## Next steps {#next-steps}

- [Manage in Studio](studio-management.md) · [Operations & troubleshooting](operations.md) · [Gateway configuration reference](../../reference/config/gateway.md)
