---
description: Connect Claude Code, Codex, chat apps, and SDKs to OpenViking Context API, configure built-in OpenViking tools, and manage long-conversation compaction.
---

# Connect clients & built-in tools

Every client needs three things: the **gateway address** (`<server>/context`), a **gateway key** (`ovgw_…`, or a user's OpenViking API key if `openviking_keys: true`), and an enabled **upstream** speaking the client's API and model.

Two universal rules: direct subscription logins are rejected (use an API-key upstream or proxy such as CLIProxyAPI for Codex), and OpenAI **Responses** clients must send full history with `store: false`.

## Client settings at a glance {#client-settings}

Copy ready-to-use snippets from Studio's **Connect** tab. Anthropic clients omit `/v1`; OpenAI-compatible clients add `/v1`; Ark SDKs add `/api/v3` or `/api/compatible`.

| Client | Protocol | Base URL | Conversation recognition |
| --- | --- | --- | --- |
| [Claude Code](#claude-code) | Anthropic Messages | `https://ov.example.com/context` | Claude Code session header |
| [Codex CLI](#codex-cli) | Responses | `https://ov.example.com/context/v1` | Codex session header |
| [Chat clients / SDKs](#chat-clients-and-sdks) | Matching API | `…/context/v1` (Anthropic: `…/context`) | `X-OpenViking-Session` (recommended) |
| [Open WebUI](#open-webui) | Chat Completions | `https://ov.example.com/context/v1` | `X-OpenViking-Session` |
| [OpenCode / pi / DSH](#opencode-pi-dsh) | Any of the three | `…/context/v1` (Anthropic: `…/context`) | Session header or reply history |
| [OpenClaw / Hermes](#openclaw-and-hermes) | Chat / Anthropic | `…/context/v1` (Anthropic: `…/context`) | Reply history / `session_affinity_header` |
| [Ark / ModelArk SDKs](#ark-sdks) | Any of the three | `…/context/api/v3` or `…/context/api/compatible` | Client headers |

## Common request headers {#common-headers}

All `X-OpenViking-*` headers are stripped before forwarding upstream.

### Bring your own provider key {#bring-your-own-provider-key}

On `auth_mode: passthrough` upstreams, keep the gateway key in the client's API key field and pass `X-OpenViking-Upstream-Key: <provider-key>` on every request (missing returns `401 upstream_key_missing`).

### Override context profile settings {#override-profile-settings}

On a new conversation's first request, send `X-OpenViking-Context: {"recall":false,"disabled_tools":["rm","mv"]}` to override allowed fields (tools and limits can only narrow; sealing cannot be changed; see [Client overrides](studio-management.md#client-overrides)).

### Tell memory apart by peer {#peer}

When one key serves multiple counterparts, pass `X-OpenViking-Actor-Peer: <peer-id>` (single valid segment; invalid returns `400 peer_invalid`; falls back to `default_peer_id`). Recall includes that peer's memory and user messages tag `peer_id`; set `recall_peer_scope: "actor"` to leave other peers out of recall and make the request peer the default for the `find`, `search` and `remember` tools; the model can still search every peer with `search` (`mode="context"`, `peer_scope="all"`).

To keep conversations with a peer from writing user-level memories, use `recall_peer_scope: "actor"` and set `memory_policy.self.enabled` to `false` for the OpenViking user ([user settings](../../reference/api/admin.md#patch-user-settings)); under `"all"`, `remember` names no peer and would then save nothing.

**Note**: peer scoping is not access isolation; issue [one key per person](studio-management.md#issue-a-key) for hard isolation.

### Add custom headers per client {#add-a-header}

| Client | Configuration |
| --- | --- |
| Claude Code | `export ANTHROPIC_CUSTOM_HEADERS=$'X-OpenViking-Upstream-Key: <key>\nX-OpenViking-Context: {"recall":false}'` |
| Codex CLI | `http_headers` or `env_http_headers` under `[model_providers.openviking]` |
| OpenAI / Anthropic SDKs | Client `default_headers` or per-call `extra_headers` |
| Open WebUI | Custom headers JSON on the connection |

### Get diagnostics in the reply {#response-diagnostics}

A reply can carry what the gateway did for that request: context, timings, provider calls, and built-in tool calls. The deployment sets [`response_diagnostics: true`](../../reference/config/gateway.md#gateway-fields) (off by default), and the request sends `X-OpenViking-Diagnostics: 1`; any other value is ignored.

```bash
curl https://ov.example.com/context/v1/chat/completions \
  -H "Authorization: Bearer $OPENVIKING_GATEWAY_KEY" -H "Content-Type: application/json" \
  -H "X-OpenViking-Diagnostics: 1" \
  -d '{"model": "example-model", "messages": [{"role": "user", "content": "When is the release?"}]}'
```

The reply then has one more key, `openviking_diagnostics`, whose value looks like this:

```json
{
  "request_id": "7c1e4a90b2d8435f9a06e3d15b7f2c84",
  "context": {"applied": true, "recall_count": 4, "recall_reason": "recalled"},
  "timings_ms": {"auth": 3.1, "read": 0.4, "route": 1.2, "prepare": {"total": 212.5, "recall": 180.3}, "upstream_ttfb": 1826.4},
  "upstream_calls": [
    {"kind": "model", "upstream_id": "example-upstream", "model": "example-model", "status": 200, "duration_ms": 1830.2, "usage": {"prompt_tokens": 5200, "completion_tokens": 48, "total_tokens": 5248}, "stop_reason": "tool_calls", "response_id": "chatcmpl-example-1"},
    {"kind": "tool_continuation", "upstream_id": "example-upstream", "model": "example-model", "status": 200, "duration_ms": 950.6, "usage": {"prompt_tokens": 6300, "completion_tokens": 120, "total_tokens": 6420}, "stop_reason": "stop", "response_id": "chatcmpl-example-2"}
  ],
  "tools": [{"round": 1, "name": "openviking_search", "outcome": "done", "duration_ms": 142.7, "result_bytes": 5120, "arguments": {"query": "release date"}, "result": "The release is planned for May 20. …", "result_truncated": true}],
  "degradations": []
}
```

| Reply | Where the key is |
| --- | --- |
| JSON reply, or a [gateway error](../../reference/api/gateway.md#model-route-errors) | Top level. A JSON reply is written out again, so number formatting may differ |
| Chat Completions stream | Last chunk, which then arrives together with `[DONE]` |
| Messages stream | `message_stop` data |
| Responses stream | `response` object of `response.completed`, `response.incomplete`, or `response.failed` |
| Error event the gateway adds to a Chat Completions or Messages stream | Beside `error` |

Fields without a value are left out; `upstream_calls`, `tools`, and `degradations` can be empty lists:

| Field | Content |
| --- | --- |
| `request_id` | Same as the `X-OpenViking-Request-Id` response header |
| `context.applied`, `.reason` | Whether conversation context was in effect (`true` even if nothing was recalled), and if not, why (table below). `context` is missing if the request failed before that |
| `context.recall_count`, `.recall_reason` | Context items (memories, resources, skills) newly recalled for this request, and the outcome: `recalled`, `empty`, `disabled`, `budget`, `recall_timeout`, or an `openviking_*` error |
| `context.compaction_tokens`, `.compaction_failed` | Estimated tokens of a summary written for this request, and why compaction failed |
| `timings_ms` | Milliseconds. `auth`: key check; `read`: receiving the request body; `route`: choosing the upstream; `prepare.total`: adding context, including `prepare.recall` and `prepare.compaction`; `seal`: all [secret sealing](overview.md#seal-secrets), partly inside `prepare.total`; `upstream_ttfb`: first response from the upstream that answered |
| `upstream_calls[]` | Provider calls in order. `kind` is `model`, `tool_continuation`, or `summary`; `usage` holds the token counts the provider reported; `error` is a gateway reason code. Responses calls have `provider_status` / `incomplete_reason` instead of `stop_reason` |
| `tools[]` | [Built-in tool](#openviking-tools) calls in order. `outcome` is `done`, `failed`, `skipped` (not run), or `unknown` (no result seen; a write may have taken effect). `result_bytes` is the size of the text the call returned |
| `tools[].arguments`, `.result` | What the model passed (an object, or a string if it is not a JSON object), and the text the call returned, up to 4096 bytes, with `result_truncated: true` if cut. With [secret sealing](overview.md#seal-secrets) on, `result` is left out and `arguments` keep their references |
| `tools[].reason` | Not run: `tools_closed`, `round_limit`, `token_budget`, `history_budget`. Unknown: `timeout`, `receipt_missing`. Failed: an error code such as `invalid_arguments`, `tool_error`, or `openviking_http_503`. `reused_receipt` marks the result of an earlier attempt |
| `failover[]` | Upstreams given up on before another was tried: `upstream_id`, `status`, `reason`, and `kind: "summary"` for a summary call. Only after a failover |
| `degradations[]` | [Degraded flags](operations.md#cache-compaction-and-degraded), as in `X-OpenViking-Degraded` |

| `context.reason` | Meaning |
| --- | --- |
| `responses_store_enabled` / `responses_server_state` | Responses without `store: false`, or with `previous_response_id`, `conversation`, or `background` |
| `plugin_present` | A native OpenViking plugin is active in this conversation, with nothing to replay |
| `auxiliary_request` | A client housekeeping call with nothing to replay |
| `subagent_request` | A sub-agent call with nothing to replay |
| `compressed_body` | The request has a `Content-Encoding` |
| `unsafe_json` | The body is empty or cannot be parsed safely |
| `probe` | A connectivity check from the service in front of the gateway |
| `prepare_timeout` / `memory_store_failure` | Context preparation ran out of time or failed; the model was called without it |

- **Never included**: the text and URIs of recalled context, provider error messages, upstream addresses, and gateway or provider keys.
- **No key in**: provider error bodies and `error` events relayed as is; compressed or non-JSON provider replies; streams that break off, unless the gateway adds an error event; Chat Completions streams with no `finish_reason`, and Messages or Responses streams with no final event; other routes such as `count_tokens`.
- **Reading it in a client**: a non-streaming reply has it as an extra field, such as `reply.openviking_diagnostics` in the Python SDKs. In a stream, read it from the closing event itself: some helpers that rebuild a final message, such as Anthropic's `get_final_message()` / `finalMessage()`, leave it out. Many clients print a gateway error's body in full, this object included.

## Client setup guides {#client-setup}

### Claude Code {#claude-code}

```bash
export ANTHROPIC_BASE_URL=https://ov.example.com/context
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
name = "OpenViking Context API"
base_url = "https://ov.example.com/context/v1"
wire_api = "responses"
env_key = "OPENVIKING_GATEWAY_KEY"
```

Codex tries WebSocket (HTTP 426) and falls back to HTTP automatically. For ChatGPT subscriptions, add [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) as a *Custom* **Responses** upstream.

### Chat clients and SDKs {#chat-clients-and-sdks}

```python
from openai import OpenAI

client = OpenAI(base_url="https://ov.example.com/context/v1", api_key="<gateway-key>")
reply = client.chat.completions.create(
    model="<model>",
    messages=[{"role": "user", "content": "What did we decide about the release date?"}],
    extra_headers={"X-OpenViking-Session": "chat-42"},
)
```

- Pass `"stream_options": {"include_usage": true}` on streaming Chat Completions; Responses requires full history and `store: false`; Anthropic uses `…/context`.
- Embedded apps can send `X-OpenViking-Session-Prefix: <prefix>` (1–32 alnum/`_`/`-`) to customize saved session prefixes.
- Mid-stream provider drops or timeouts emit a protocol-native error event (`error` / `response.failed`) before closing the stream.

### Open WebUI {#open-webui}

Add an OpenAI-compatible connection (`https://ov.example.com/context/v1` + gateway key) in **Admin Panel → Settings → Connections**, set custom headers `{"X-OpenViking-Session":"{{CHAT_ID}}","X-OpenViking-Task":"{{TASK}}"}`, and set env `RAG_SYSTEM_CONTEXT=true` (users sharing one connection share memory).

### OpenCode, pi, and DSH {#opencode-pi-dsh}

Disable any native OpenViking plugin, export `OPENVIKING_GATEWAY_KEY`, and add an `openviking` provider (copy snippets from Studio's **Connect** tab):
- **OpenCode** (`~/.config/opencode/opencode.json`): `baseURL: "https://ov.example.com/context/v1"`, `apiKey: "{env:OPENVIKING_GATEWAY_KEY}"`, `npm`: `@ai-sdk/openai-compatible`, `@ai-sdk/openai` (Responses), or `@ai-sdk/anthropic`.
- **pi** (`~/.pi/agent/models.json`): `apiKey: "$OPENVIKING_GATEWAY_KEY"`, `api`: `openai-completions` / `openai-responses` (`…/context/v1`) or `anthropic-messages` (`…/context`).
- **DSH** (`cordis.patch.yml`): same `api`/`baseURL` as pi under `llm-pi-ai → providers.openviking` with `apiKeyEnv: OPENVIKING_GATEWAY_KEY`.

### OpenClaw and Hermes {#openclaw-and-hermes}

Disable native plugins first (the gateway auto-skips heartbeat, cron, and sub-agent wake-ups):
- **OpenClaw**: add `models.providers.openviking` (`baseUrl`, `api`, `apiKey`) and set `agents.defaults.model.primary` to `openviking/<model>`.
- **Hermes** (`config.yaml`): set `api: "https://ov.example.com/context/v1"`, `api_key`, and `session_affinity_header: X-OpenViking-Session` (never hardcode a session ID in `extra_headers`).

### Volcano Engine Ark and BytePlus ModelArk SDKs {#ark-sdks}

Swap only the base URL and key — native `/api/v3/*` and `/api/compatible/v1/messages` routes work directly:

```python
from volcenginesdkarkruntime import Ark

client = Ark(base_url="https://ov.example.com/context/api/v3", api_key="<gateway-key>")
```

## Verify connection and conversation recognition {#conversation-recognition}

Send two messages in one chat and confirm Studio **Requests** shows both as `200`, under the same **Conversation**, with **Saving** = **On**. Header precedence:
`X-OpenViking-Session` → `thread-id` → `x-claude-code-session-id` → `x-opencode-session-id` → `x-deepseek-harness-session-id` → `Ark-Agent-Session-Id` → `x-session-id` → `session-id` → `session_id` (requires `underscores_in_headers on` in nginx), falling back to latest assistant reply matching.

## Built-in OpenViking tools {#openviking-tools}

![One reply with OpenViking tools executed inside the gateway loop](/gateway/tool-loop.en.svg)

With **OpenViking tools** enabled on both profile and upstream (default), the gateway runs `openviking_*` calls internally and replays rounds unchanged on later turns; client tools still pass back to the client.

### Available tools, notices, and controls {#choose-tools}

Tools mirror your OpenViking server's MCP surface (prefixed `openviking_`): `find`, `search`, `grep`, `glob`, `session_history`, `list`, `tree`, `read`, `remember`, `write`, `edit`, `add_resource`, `add_skill`, `rm`, `mv`, `download`.

> **Warning**: selected tools run **without client approval prompts** (full set ≈ 3,500 input tokens). Uncheck `rm`/`mv` for chat apps (legacy `forget` disables both), or set `tools_read_only: true` on the profile (API only) to offer only tools marked read-only; use a plugin or MCP if per-call approval is required. **Show tool calls** emits one-line notices (e.g. `> OpenViking find: "..." — done`).

### Client requirements and skip reasons {#client-requirements}

Clients must resend full history (`store: false` on Responses). Tool availability locks on the first eligible request; inspect `tool_skip_reason` in **Requests**:

| `tool_skip_reason` | Cause |
| --- | --- |
| `tools_require_full_history` | Responses lacked `store: false` or full history |
| `upstream_tools_disabled` | Upstream disabled **Allow OpenViking tools** |
| `tools_multiple_choices` / `tools_structured_output` | `n > 1` or structured output requested |
| `tools_non_function` / `tools_forced_choice` | Non-function tool or `tool_choice` not `auto`/`none` |
| `deepseek_reasoning_history_required` | DeepSeek thinking missing reasoning (enable **Restore reasoning** on upstream) |
| `tool_name_collision` | Client already exposes OpenViking tools |
| `tools_unavailable` / `tools_not_selected_at_session_start` | Tool discovery failed or zero tools selected |

### Import files and skills {#import-files-and-skills}

With `add_resource` / `add_skill` enabled: **URLs** import directly; **client shell tools** receive one-time `<public_url>/context/uploads` links (or `mcp_file_links: direct`); **embedded `base64`/`text` attachments** import without a shell (remote attachment URLs are not fetched; subject to `max_body_bytes`).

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
