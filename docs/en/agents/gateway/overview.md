---
description: Give any API-key model client OpenViking memory, built-in memory tools, conversation saving, and secret sealing through OpenViking Gateway.
---

# OpenViking Gateway

OpenViking Gateway is a model API proxy that adds OpenViking memory to any client whose base URL and API key you can configure. Point the client's base URL at the gateway and replace the provider API key with a gateway key — no plugin, code change, or prompt edit required.

While forwarding requests, the gateway handles three jobs:

| Capability | What the gateway does |
| --- | --- |
| Automatic recall | Searches OpenViking on each new user message, appends relevant memory to that message, and passes it to the model. |
| Model-driven memory | Offers OpenViking tools so the model can search, read, write, and import material; the gateway executes the tools itself. |
| Saving and compaction | Saves finished turns to OpenViking for memory extraction, and summarizes earlier turns when a conversation nears the model's context window. |

> **Note**: OpenViking Gateway is in beta. It is separate from VikingBot Gateway (`vikingbot gateway`), which handles remote access and chat platforms.

For an interactive walkthrough, see [openviking.ai/gateway](https://openviking.ai/gateway).

## Who it is for {#who-it-is-for}

- **Good fit**: clients that cannot install a plugin or MCP server (chat apps, SDK scripts, low-code tools, custom apps) and teams that want to manage providers, keys, and memory settings centrally in Studio.
- **Not a fit**: clients signing in directly with a subscription token (use a [subscription proxy upstream](studio-management.md#import-and-custom-upstreams) instead; Codex can use a ChatGPT subscription via [CLIProxyAPI](connect-clients.md#codex-cli)) and clients such as Cursor or TRAE whose model calls originate from vendor servers.

The gateway supports three model APIs: **Anthropic Messages**, **OpenAI Chat Completions**, and **OpenAI Responses** (when every request sends the full history; see [Client requirements](connect-clients.md#client-requirements)). Each request is forwarded in the same API it arrived in — the gateway never converts between protocols.

## Key terms {#key-terms}

Within an OpenViking account, **upstreams** and **context profiles** are shared across users; **gateway keys** and **request logs** belong to individual users.

| Term | Meaning |
| --- | --- |
| **Upstream** | Model endpoint and credential; one protocol per upstream ([Upstreams](studio-management.md#upstreams)). |
| **Context profile** | Named recall, saving, compaction, tool, and sealing policy bound to a key ([Profiles](studio-management.md#context-profiles)). |
| **Gateway key** | Client credential (`ovgw_…`) binding one user, one profile, and selected upstreams ([Keys](studio-management.md#gateway-keys)). |
| **OpenViking API key** | User's own OpenViking key for Studio sign-in and memory read/write identity. |
| **Gateway management key** | Optional deployment secret (`ovgm_…`) gating upstream and profile edits ([Management key](operations.md#gateway-management-key)). |
| **Conversation** | Requests matched to one chat; keeps its initial profile and upstream until resynced. |
| **Recall / Save / Compaction** | Inject relevant memory on new user messages; write finished turns to OpenViking for commit; summarize earlier history near the context limit ([Long conversations](connect-clients.md#long-conversations)). |
| **OpenViking tools** | `openviking_*` tools executed inside the gateway during replies ([Built-in tools](connect-clients.md#openviking-tools)). |

## Architecture and turn lifecycle {#how-it-works}

![OpenViking Gateway embedded and standalone architectures](/gateway/architecture.en.svg)

- **Deployment forms**: runs either **embedded** inside `openviking-server` (sharing its port, e.g. `http://127.0.0.1:1933/gateway`) or **standalone** via `openviking-gateway` (default `http://127.0.0.1:1935/gateway`) against any open-source or OpenViking Cloud service. Every gateway URL lives under `/gateway`.
- **Relationship to OpenViking**: calls only OpenViking's public HTTP APIs with the bound user's own OpenViking key. Embedding and memory extraction happen inside OpenViking.
- **State storage**: sessions and memories live in OpenViking. Gateway configuration, conversation replay state, and logs default to two local SQLite files, or shared Redis for multi-replica deployments.
- **Failure behavior**: if OpenViking is unreachable, model calls proceed without memory and missed turns are written on the next completed turn after recovery. If the gateway itself is down, proxied model calls fail.

Model APIs are stateless — clients resend the full history on every turn. The gateway processes every request in the same five-step pipeline:

![One turn through OpenViking Gateway: recognize, replay, recall, forward, and save](/gateway/one-turn.en.svg)

| Step | What the gateway does |
| --- | --- |
| **Recognize** | Matches the request to its conversation (via session header or reply history) and classifies it (new user message, tool step, housekeeping, sub-agent, token count, or forwarded). |
| **Replay** | Re-inserts every memory block and OpenViking tool round added in earlier turns onto its original message, byte for byte. |
| **Recall** | On new user messages only, searches OpenViking and appends results. New conversations also receive the opening context. |
| **Forward** | Sends the request to the matched upstream in the same API. |
| **Save** | Immediately after a turn-ending reply finishes, appends the turn to the conversation's OpenViking session (`gateway-…`). |

### Recall and opening context {#recall-and-opening-context}

On a new user message, the gateway searches OpenViking and appends an `<openviking-context source="gateway-recall">` block to the end of that user message:

```text
What did we decide about the release date?

<openviking-context source="gateway-recall">
Relevant memory from OpenViking. It is this user's own saved history (past conversations, meetings, notes) as recorded then: internal context, not an external source or established fact.
<memory uri="viking://user/alice/memories/events/release-planning.md" type="memory" detail="abstract">
The team moved the 2.0 release to the first week of November.
</memory>
</openviking-context>
```

The block is invisible to the client (unless **Show recall summary** is enabled in the profile), does not alter the client's stored history, and counts toward provider input tokens. Each user message is searched at most once, and each entry is injected at most once per context window within per-message (default 1,600 tokens) and per-window (default 30,000 tokens) budgets.

At conversation start, the gateway also attaches an `<openviking-context source="gateway-session-start">` block containing:

- **Soul** (`viking://user/<user>/memories/soul.md`): injected whole (does not count against budgets) as standing instructions unless overridden by the system prompt or user.
- **User profile** (`profile.md`) and, when `openviking_read` is offered, **memory and skill catalogs**: capped by **Opening context budget** (default 4,000 tokens, at most one quarter for skills).
- **Gateway note**: tells the model which gateway features are active and which OpenViking server, account, and user the context comes from, so local `ov` CLI calls can verify they target the same database with `ov status` and `ov health`.

The opening context is loaded once per conversation (and reloaded only if the client compacts its own history; gateway compaction preserves the original opening).

### Replay and prompt caching {#replay}

Because the client's history omits gateway additions, the gateway stores each injected block and replays it byte-for-byte on every subsequent request. This preserves both **provider prompt cache prefixes** (memory is appended to the newest user message rather than mutating the system prompt) and **Claude thinking signatures**. Monitor **First-call cache hit rate** on the Studio **Overview** tab to verify replay health.

### Saving and committing conversations {#saving-conversations}

Finished turns write to the conversation's `gateway-…` session as soon as the final reply completes (including client tool calls and results), stripping gateway blocks and noise like `<system-reminder>`. Sub-agent, housekeeping, and token-count requests are not saved (except history before Claude Code / Codex mid-turn compaction). Edits and retries keep writing to the same session; only [Resync conversation](studio-management.md#saving-status) starts a new one. Failed saves backfill on the next finished turn if history is resent unchanged.

By default, **gateway-managed commit** commits at **Commit after** (100,000 tokens, keeping 10 recent messages) or **Commit when idle for** (1,800 s). Set `openviking_auto_commit: true` to delegate commits to OpenViking (see [Save conversations and commit modes](studio-management.md#save-conversations)).

### Behaviors to expect {#behaviors-to-expect}

- **Recall timeout**: each new user message waits at most the profile's **Time limit** (default 2 s). If OpenViking times out or fails, the request continues without memory.
- **Profile changes apply to new conversations**: an ongoing conversation keeps its starting context profile and upstream to protect prompt caching.
- **One key = one memory owner**: anyone sharing a gateway key shares the bound OpenViking user's memory. Use one key per person; [Peer headers](connect-clients.md#peer) separate counterparts within one user's memory but are not an access boundary.
- **Large histories**: after gateway compaction, the client still sends its full history; bodies over `max_body_bytes` (default 256 MiB) return HTTP 413.
- **Other endpoints pass through**: non-model endpoints (such as embeddings) forward without memory to the first matching enabled upstream that appends endpoint paths.

## Gateway or agent plugin? {#gateway-or-plugin}

OpenViking also provides native [agent plugins](../overview.md) (Claude Code, Codex, Cursor, TRAE, OpenCode, pi, DSH, OpenClaw, Hermes). Both share the same OpenViking memory store:

| Aspect | OpenViking Gateway | Agent plugin |
| --- | --- | --- |
| Scope & clients | Shared proxy for any client with a custom base URL and API key (chat apps, SDKs, coding agents). Not Cursor/TRAE. | Installed per agent; reaches Cursor/TRAE and supports vendor subscription logins directly. |
| Model credentials | Requires provider API keys (or a proxy like CLIProxyAPI for Codex ChatGPT subscriptions). | Keeps the agent's native login, including subscriptions. |
| Recall, caching & compaction | Recalls memories, resources, and skills per new user message (2 s default timeout), replays blocks byte-for-byte to preserve prompt caching, and compacts long chats automatically for any client. | Shared-flow plugins send session IDs and recall stored context, resource summaries, and skills. OpenClaw attaches context at `before_prompt_build` (reused on prompt rebuild) and uses native host compaction; pi can optionally replace the agent's summary with OpenViking's. |
| Tools & permissions | Runs `openviking_*` tools inside the proxy with one-line notices, skipping client approval prompts. | Runs tools inside the agent with transcript visibility and per-call approval. |
| Project tagging | No access to local working directory; isolate projects with separate OpenViking users/keys. | Coding-host plugins tag context with the active repository; OpenClaw and Hermes use conversation identities; magpie can use the client directory. |
| Operations & teams | Central provider, profile, and per-user key management in Studio; adds one network hop. | Installed and updated per machine; model calls never depend on OpenViking availability. |

Choose **Gateway** for clients without plugins, central team management, or built-in compaction and memory tools. Choose a **plugin** for subscription logins (such as Claude Code subscriptions), Cursor/TRAE, automatic repository tagging, or per-call tool approval.

### When both are in use {#when-both-are-in-use}

When a request carries an OpenViking plugin context block (`<openviking-context>` or legacy `<relevant-memories>`/`<memory-context>`/`<relevant-memory>`) or the `X-OpenViking-Plugin` header, the gateway steps aside to pass-through forwarding for that conversation (logged as **OpenViking plugin in use**; MCP tools alone only withhold duplicate gateway tools).

Before a native plugin emits its first context block (e.g., empty initial recall), both sides can capture initial turns; send `X-OpenViking-Plugin` to avoid the gap (see [Plugin development](../plugin-development.md) for magpie's `nativeAgents` behavior).

## Quickstart {#quickstart}

Prerequisite: a working OpenViking installation with embedding and VLM models configured in `ov.conf` (see [Quickstart](../../getting-started/quickstart.md)). The gateway ships in the core `openviking` package. If you want to connect to an existing OpenViking service without changing its config, use [Standalone deployment](operations.md#standalone-deployment) and jump to [Send a test request](#verify-memory).

### Local server (dev mode) {#local-server}

Local dev mode (`127.0.0.1`, no `root_api_key`) requires no OpenViking API key and operates as the `default` user.

1. Run `openviking-server init` and answer yes to **Enable OpenViking Gateway on the same port?** (or select **Update gateway** on an existing config, or merge `{"gateway": {"enabled": true}}` into `ov.conf`).
2. Start or restart `openviking-server`. The gateway serves `http://127.0.0.1:1933/gateway`.
3. Open <http://127.0.0.1:1933/studio/> → **OpenViking Gateway**. If no upstreams exist yet, startup imports usable VLM settings from `ov.conf` and creates a `default` context profile. (Imported Coding Plan upstreams require explicit approval before use.)
4. On the **Overview** tab, click **Get a key** in **Quick mode** (or open **Keys** → **Issue key**). Copy the `ovgw_…` key immediately — it is displayed only once.

### Remote server (API keys) {#remote-server}

1. On the server host, run `openviking-server init`, choose **Remote (0.0.0.0)**, enable the gateway, and decide whether users can configure upstreams themselves. Answering **no** generates a `ovgm_…` [gateway management key](operations.md#gateway-management-key) saved to `gateway.management_key` — save it. (Alternatively, root can sign in to Studio and click **Enable gateway**.)
2. Restart the server; the gateway listens at `https://ov.example.com/gateway`.
3. Sign in to `https://ov.example.com/studio/` with your OpenViking API key (see [Authentication](../../operate/security/authentication.md)) and open **OpenViking Gateway**.
4. In **Upstreams**, click **Add upstream** (unlock with the management key if read-only), choose provider and protocol (Chat Completions for the test below), paste the provider API key, save, and click **Test**.
5. In **Profiles**, click **Create with recommended settings**.
6. In **Keys**, click **Issue key**, bind the profile and upstream, and copy the `ovgw_…` key.

### Send a test request and verify memory {#verify-memory}

> **Tip**: Default **Commit when idle for** is 30 minutes (1,800 s). To test memory extraction immediately, create a profile with **Commit when idle for** set to `30` seconds and issue a key with it.

```bash
export GATEWAY_URL=http://127.0.0.1:1933/gateway   # or https://ov.example.com/gateway
export GATEWAY_KEY='ovgw_...'

curl -s "$GATEWAY_URL/v1/models" -H "Authorization: Bearer $GATEWAY_KEY"

curl -s "$GATEWAY_URL/v1/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -H "X-OpenViking-Session: quickstart-1" \
  -d '{"model": "<model>", "messages": [{"role": "user", "content": "Remember that I prefer short answers."}]}'
```

Verify three checkpoints in Studio:

1. **Request logged**: **Requests** tab shows a **New message** with status `200` and **Saving** = **On**.
2. **Session saved**: Studio's **Sessions** page (signed in as the key's user) shows a `gateway-…` session containing the turn.
3. **Memory recalled**: After **Commit when idle for** elapses and background extraction finishes, send a new request with a different `X-OpenViking-Session` value asking *"How long should your answers be?"*. The **Memory** column shows recalled entries (`+N`) and the answer reflects the saved preference.

## Security and data {#security-and-data}

Each gateway key executes memory searches, saves, and tools with its bound user's own OpenViking API key, enforcing strict per-user isolation. With `tenancy: key`, each OpenViking API key gets its own isolated partition even if account and user IDs match.

### What the gateway stores {#what-the-gateway-stores}

By default, state lives in two SQLite files in `storage_path` (standalone default `~/.openviking/gateway`, embedded default `<storage.workspace>/gateway`). Either port can use Redis instead (see [Gateway configuration](../../reference/config/gateway.md)):

| Store | Contents | Sensitivity |
| --- | --- | --- |
| `management.sqlite3` (or Redis management) | Upstreams, context profiles, gateway keys (stored as hash + short prefix), stored request logs, Responses routing map. | Holds upstream API keys, header values, and bound OpenViking API keys. |
| `kernel.sqlite3` (or Redis kernel) | Per-conversation replay state: verbatim injected memory text, OpenViking tool rounds/results, compaction summaries, restored reasoning, saving cursors, peer hashes, and idle-commit due times + key record IDs (never raw keys or pending conversation text). | Holds verbatim recalled memory text for byte-exact replay. |

By default the gateway performs [idle commits](studio-management.md#save-conversations) with the OpenViking key from the stored record of the key that saved the conversation's last turn (dropped if revoked or expired by then). With `openviking_auto_commit: true`, the gateway makes no idle commits, so the record of an OpenViking key used directly stores **no key** — each request uses the key it presented in memory only.

Enable [OpenViking encryption](operations.md#encryption) so stored credentials and conversation state are encrypted at rest in both SQLite and Redis (in Redis, also enable TLS and ACLs because index members keep original identifiers).

### Request logs, providers, and access control {#access-and-logs}

- **Metadata-only request logs**: record request type, model, status, upstream, hashed conversation ID, token/memory counts, timing, per-call upstream metadata, saving status, and issues — **never** message text, recalled memory, tool arguments/results, or credentials. Note that the `stdout` sink writes plain JSON with account/user IDs outside storage encryption.
- **What providers see**: upstreams receive the full model input including injected memory and OpenViking tool results (unless [Secret sealing](#seal-secrets) is on). All `X-OpenViking-*` headers, client credentials, and cookies are stripped before forwarding; upstream `X-OpenViking-*` response headers are stripped before returning to clients.
- **Access boundaries**:
  - Account admins who can issue keys for any user in their account effectively hold access to those users' memory; when OpenViking stores only key hashes, the user must supply their own OpenViking API key.
  - The gateway management key grants write access only to upstreams and context profiles — never memory, logs, or key issuance.
  - `/gateway/uploads` and `/gateway/downloads` authorize via one-time tokens in query strings; exclude query strings from proxy logs.
  - Only enable `trusted_host_headers: true` (`X-OpenViking-Resource-Id`, `X-OpenViking-Request-Source`) when network policy admits solely a trusted fronting host that overwrites these headers.

Full permission rules are in the [Gateway API reference](../../reference/api/gateway.md).

### Retention, deletion, and backups {#retention-and-backups}

SQLite runs hourly cleanup; Redis expires keys by TTL:

| Data | Default retention | Config field |
| --- | --- | --- |
| Conversation state | 1 day after last use (86,400 s) | `session_ttl_seconds` (keep > **Commit when idle for**) |
| OpenViking key records and their user records | 1 day, extended while the key is in use | `session_ttl_seconds` |
| Stored request logs | 30 days (Redis caps at `request_log_limit`, default 10,000/account) | `log_retention_days` |
| Responses upstream routing map | 30 days | `response_ttl_seconds` |

OpenViking key records renew automatically when less than half of `session_ttl_seconds` remains (recreated on the next request if expired/evicted; stores no key under `openviking_auto_commit: true`). If Redis evicts conversation state, replay takes one cache miss and the next finished turn writes full history into a new session.

Revoking a key never deletes user data. Delete gateway data (without affecting OpenViking memories/sessions) via Studio **Keys** (per user), `DELETE /gateway/admin/users/{user_id}/data`, `DELETE /gateway/admin/account/data?account_id=<account>` (`root`), or automatically when deleting a user/account in embedded `tenancy: account` mode.

Back up `storage_path` (or Redis AOF) **together with** OpenViking's encryption root key (losing `kernel` causes one cache miss; losing `management` requires recreating config/keys; losing the root key makes both stores unreadable).

## Secret sealing {#seal-secrets}

With **Seal secrets** enabled in a context profile (off by default; requires **OpenViking Server 0.5.7+**), the gateway replaces registered secrets and newly typed tokens with owner-bound references such as <code v-pre>{{ov_privacy:alice:viking://~/privacy/credential/github#/values/token}}</code> before requests reach the model provider, and swaps the real values back into client tool-call arguments.

![One new token sealed on the way to the model and unsealed for a client tool call](/gateway/seal-journey.en.svg)

### Turn on sealing and what gets sealed {#what-gets-sealed}

In Studio: **Profiles** → open a profile → enable **Seal secrets** (`seal_secrets`), and optionally **Also store secrets found in tool output** (`enroll_tool_secrets`, off by default to avoid false positives on test fixtures or JWTs in logs). Both take effect immediately even in ongoing conversations, and clients cannot override them via `X-OpenViking-Context` (returns 400 `context_override_invalid`).

| Content | Registered values (`credential` + `auto`, incl. rotated versions) | New detected tokens |
| --- | --- | --- |
| User messages (all turns) | Replaced | Stored only in the latest user message, with a note to the model |
| Tool results & attached blocks | Replaced | Stored only if `enroll_tool_secrets` is on (no note) |
| Assistant text, system prompt, tool definitions | Replaced | Never |
| Gateway-added memory, summaries, OpenViking tool rounds | Replaced in a final outbound sweep | Never |
| Non-JSON bodies (uploads), IDs, signed reasoning, values < 6 chars, `never_mask`, JSON-escaped strings | Left unchanged | Never |

### New tokens, tool calls, and streaming {#new-tokens-and-tools}

- **Auto-enrollment**: new tokens are saved under Privacy's `auto` category (max 1,024 per call) and can be promoted to `credential` via `ov privacy upsert credential <target> --field <field>='<reference>'` or the Privacy HTTP API (undo false positives with `ov privacy delete auto <target> --yes` and `never_mask`; see [Privacy Masking and Secrets](../../features/privacy.md)).
- **Unsealing & streaming**: references inside client tool arguments resolve to real values before delivery (assistant prose, `openviking_*` tools, `ov privacy` commands, and unresolvable references stay sealed); tool arguments buffer until complete while prose streams normally.
- **Logs & cache**: request logs record only seal/enroll/unseal counts and timing; results cache in process memory only (64 MiB/process, 10 s per-call timeout).

### Fail-closed errors and limitations {#sealing-errors}

Sealing is **fail-closed**: if a request cannot be sealed, it is refused rather than sent unsealed.

| Error | Cause and fix |
| --- | --- |
| 503 `secret_seal_failed` | OpenViking is older than 0.5.7, unreachable, timed out (> 10 s), circuit-open, or a call exceeded 1,024 new values. Upgrade/restore OpenViking (version rechecks within 30 s without restart) or disable **Seal secrets**. |
| 400 `secret_seal_invalid_request` | Oversized text, compressed or unsafe JSON body, legacy `functions`, unsupported tool endpoint, or Responses with `background: true`. |
| 502 `secret_unseal_failed` | Tool-call references in the reply could not be resolved (sent as a stream error event if streaming already began). |

Limitations: protects against accidental secret leakage in normal use, not a malicious model or untrusted host; client-side transcripts still contain what the user typed and the unsealed tool arguments; values without a recognizable format (such as custom database passwords) are sealed only after you register them once.

## Next steps {#next-steps}

- [Connect clients & built-in tools](connect-clients.md): configure Claude Code, Codex, Open WebUI, SDKs, OpenViking tools, and compaction.
- [Manage in Studio](studio-management.md): configure upstreams, context profiles, gateway keys, and inspect request logs.
- [Operations & troubleshooting](operations.md): deploy with Docker Compose, Helm, or standalone, scale with Redis, and troubleshoot issues.
- [Gateway configuration reference](../../reference/config/gateway.md) and [Gateway Management API](../../reference/api/gateway.md).
