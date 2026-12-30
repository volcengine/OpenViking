---
description: Give any API-key model client OpenViking memory, built-in memory tools, conversation saving, and secret sealing through OpenViking Context API.
---

# OpenViking Context API

OpenViking Context API is a model API proxy. Point any client's base URL at the gateway and swap in a gateway key to add **automatic recall**, **built-in OpenViking tools**, **conversation saving**, and **long-conversation compaction** — with no plugin or code changes.

> Formerly OpenViking Gateway. Only the name changed: gateway keys, the `openviking-gateway` command and the `gateway` config stay the same. The address prefix changed from `/gateway` to `/context`; `/gateway` will be removed soon, so please switch to `/context`.

> Separate from `vikingbot gateway` (which connects chat platforms). Interactive walkthrough: [openviking.ai/gateway](https://openviking.ai/gateway).

## Who it is for {#who-it-is-for}

- **Good fit**: clients with configurable base URL and API key (chat apps, SDKs, low-code tools, Claude Code, Codex), and teams managing providers and memory policies centrally in Studio.
- **Not a fit**: direct subscription logins (Codex can proxy a ChatGPT subscription via [CLIProxyAPI](connect-clients.md#codex-cli)) and vendor-hosted callers like Cursor or TRAE.
- **Protocols**: native pass-through for **Anthropic Messages**, **OpenAI Chat Completions**, and **OpenAI Responses** (full history required) — never converts protocols.

## Key terms {#key-terms}

Within an OpenViking account, **upstreams** and **context profiles** are shared across users; **gateway keys** and **request logs** belong to each user.

| Term | Purpose |
| --- | --- |
| **Upstream** | Model endpoint and credential; one protocol per upstream ([Upstreams](studio-management.md#upstreams)). |
| **Context profile** | Named recall, saving, compaction, tool, and sealing policy ([Profiles](studio-management.md#context-profiles)). |
| **Gateway key (`ovgw_…`)** | Binds 1 OpenViking user + 1 context profile + selected upstreams ([Keys](studio-management.md#gateway-keys)). |
| **Management key (`ovgm_…`)** | Deployment secret required to change upstreams and profiles ([Management key](operations.md#gateway-management-key)). |
| **OpenViking tools** | `openviking_*` tools executed inside the gateway during replies ([Built-in tools](connect-clients.md#openviking-tools)). |

## Architecture and turn lifecycle {#how-it-works}

![OpenViking Context API embedded and standalone architectures](/gateway/architecture.en.svg)

- **Deployment forms**: **embedded** in `openviking-server` (default `127.0.0.1:1933/context`) or **standalone** via `openviking-gateway` (default `127.0.0.1:1935/context`). Every route lives under `/context`.
- **Storage & failover**: memories live in OpenViking; gateway config and replay state default to local SQLite (shared Redis for multi-replica). If OpenViking is unreachable, model calls proceed without memory and backfill after recovery.

![One turn through OpenViking Context API: recognize, replay, recall, forward, and save](/gateway/one-turn.en.svg)

Every request runs five steps: **Recognize conversation → Replay earlier injections → Recall on new user messages → Forward upstream → Save finished turn**.

### Recall and opening context {#recall-and-opening-context}

- **Per-turn recall**: searches OpenViking on new user messages only and appends `<openviking-context source="gateway-recall">` (hidden from clients by default; 1,600-token message budget, 30,000-token window budget, no duplicates per window).
- **Opening context**: injected once at conversation start via `<openviking-context source="gateway-session-start">` with `soul.md` (whole, outside budgets), `profile.md`, memory/skill catalogs (4,000-token opening budget), and a gateway identity note.

### Replay and prompt caching {#replay}

The gateway stores injected memory and tool blocks and replays them byte-for-byte in later turns — preserving both **provider prompt cache prefixes** (system prompt stays untouched) and **Claude thinking signatures**. Track **First-call cache hit rate** in Studio **Overview**.

### Saving and committing conversations {#saving-conversations}

- **Saving**: writes finished turns immediately to `gateway-…` sessions (stripping gateway blocks and noise; sub-agent/housekeeping/count calls skipped). Failed turns backfill on the next finished turn; only [Resync conversation](studio-management.md#saving-status) starts a new session.
- **Committing**: defaults to **gateway-managed commit** at **100,000 tokens** (keeping 10 recent messages) or **1,800 s idle**; set `openviking_auto_commit: true` to delegate to OpenViking ([Save conversations](studio-management.md#save-conversations)).

### Behaviors to expect {#behaviors-to-expect}

- **Recall timeout**: 2 s default; timeouts forward without memory.
- **New conversations only**: profile changes apply to new conversations (except secret sealing) to protect prompt caching.
- **One key per person**: shared keys share memory; [Peer headers](connect-clients.md#peer) narrow recall only and are not an access boundary.
- **Size & pass-through**: bodies over `max_body_bytes` (default 256 MiB) return HTTP 413; non-model paths (e.g. embeddings) pass through without memory.

## Gateway or agent plugin? {#gateway-or-plugin}

| Aspect | OpenViking Context API | Native [Agent plugin](../overview.md) |
| --- | --- | --- |
| Clients | Any base-URL/API-key client (not Cursor/TRAE) | Coding agents & frameworks (incl. Cursor/TRAE, subscriptions) |
| Tools | Executed inside gateway without per-call prompts | Executed in agent with host permission prompts |
| Project scope | Isolate via separate users/keys | Automatic repository or conversation tagging |
| Operations | Central management in Studio; adds one network hop | Per-machine install; never sits on the model hot path |

### When both are in use {#when-both-are-in-use}

If a request carries a plugin context block (`<openviking-context>` or legacy variants) or `X-OpenViking-Plugin`, the gateway steps aside to pass-through for that conversation (MCP tools alone only hide duplicate gateway tools). Send `X-OpenViking-Plugin` to avoid double capture before the first context block appears.

## Quickstart {#quickstart}

Prerequisite: a working OpenViking server (see [Quickstart](../../getting-started/quickstart.md), or [Standalone deployment](operations.md#standalone-deployment)).

### Local server (dev mode) {#local-server}

1. Run `openviking-server init` and enable the embedded gateway (or add `{"gateway": {"enabled": true}}` to `ov.conf`), then restart.
2. Open `http://127.0.0.1:1933/studio/` → **Context API** (auto-imports `ov.conf` VLM as an upstream and creates `default` profile).
3. Click **Get a key** on **Overview** and copy the `ovgw_…` key (shown once).

### Remote server (API keys) {#remote-server}

1. Run `openviking-server init` for remote binding with gateway enabled, copy the generated `ovgm_…` management key, and restart.
2. Sign in to `https://ov.example.com/studio/` with your OpenViking API key → **Context API**.
3. Click **Enter gateway management key** and paste it → add and **Test** an upstream → create a recommended profile → issue a `ovgw_…` key.

### Send a test request and verify memory {#verify-memory}

> Tip: use a test profile with **Commit when idle for** set to `30` s (default 1,800 s) for immediate memory verification.

```bash
export GATEWAY_URL=http://127.0.0.1:1933/context
export GATEWAY_KEY='ovgw_...'

curl -s "$GATEWAY_URL/v1/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_KEY" -H "Content-Type: application/json" \
  -H "X-OpenViking-Session: quickstart-1" \
  -d '{"model": "<model>", "messages": [{"role": "user", "content": "Remember that I prefer short answers."}]}'
```

Verify in Studio: **Requests** shows `200` with saving On → **Sessions** shows `gateway-…` → after idle commit, send a new `X-OpenViking-Session` asking *"How long should your answers be?"* and confirm `+N` in **Memory**.

## Security and data {#security-and-data}

Every gateway key calls OpenViking as its bound user; `tenancy: key` isolates each OpenViking API key into its own partition.

### What the gateway stores {#what-the-gateway-stores}

| Store (SQLite or Redis) | Contents | Security requirement |
| --- | --- | --- |
| `management` | Upstreams, profiles, key hashes, request logs, Responses routing | Holds provider & OpenViking keys — enable [encryption](operations.md#encryption) |
| `kernel` | Verbatim replayed memory, tool rounds, summaries, cursors, idle deadlines | Holds recalled memory text — enable encryption (+ Redis TLS & ACLs) |

### Request logs, providers, and access control {#access-and-logs}

- **Metadata-only logs**: record timing, tokens, status, and counts — **never** message text, memory text, or keys (`stdout` writes plain JSON).
- **Header stripping**: all `X-OpenViking-*` headers, client credentials, and cookies are stripped before forwarding; strip query strings from proxy logs for `/context/uploads` and `/context/downloads`.
- **Boundaries**: management keys edit upstreams/profiles only; account admins can issue keys for account members; enable `trusted_host_headers: true` or [`host_routing: true`](operations.md#host-routing) only behind a trusted fronting proxy; limit upstreams to public HTTPS addresses with [`upstream_egress: public`](operations.md#upstream-egress).

### Retention, deletion, and backups {#retention-and-backups}

- **Default retention**: conversation state & OpenViking key records `session_ttl_seconds` (1 day, auto-renewed while active); logs 30 days (`log_retention_days`); Responses routing 30 days (`response_ttl_seconds`).
- **Deletion**: revoking a key keeps data; delete gateway data via Studio **Keys → Delete user's gateway data** or `DELETE /context/admin/users/{user_id}/data` (OpenViking data untouched).
- **Backups**: back up `storage_path` (or Redis AOF) **with** the encryption root key (losing `kernel` causes one cache miss; losing the root key makes both stores unreadable).

## Secret sealing {#seal-secrets}

With **Seal secrets** enabled in a profile (off by default; requires **OpenViking 0.5.7+**), the gateway replaces secrets with <code v-pre>{{ov_privacy:...}}</code> references before sending to providers and unseals them in client tool arguments.

![One new token sealed on the way to the model and unsealed for a client tool call](/gateway/seal-journey.en.svg)

### Turn on sealing and what gets sealed {#what-gets-sealed}

Enable `seal_secrets` (and optionally `enroll_tool_secrets`) on the profile — takes effect immediately and cannot be overridden by clients (HTTP 400).

| Scope | Replace registered secrets | Auto-enroll new tokens |
| --- | --- | --- |
| User messages | All turns | Latest user message only |
| Tool results & attachments | Yes | Only when `enroll_tool_secrets` is on |
| Assistant, system, tools, gateway blocks | Final outbound sweep | Never |
| Non-JSON, < 6 chars, `never_mask`, signed reasoning | Unchanged | Never |

### New tokens, tool calls, and streaming {#new-tokens-and-tools}

- **Auto-enrollment**: new tokens save to Privacy `auto` (max 1,024/call); promote via `ov privacy upsert credential` or undo false positives with `delete` + `never_mask` ([Privacy Masking and Secrets](../../features/privacy.md)).
- **Unsealing & streaming**: only client tool arguments unseal (prose, `openviking_*` tools, `ov privacy` commands, and broken references stay sealed); tool args buffer until complete while prose streams normally.
- **Logs & cache**: logs counts and timing only; in-memory cache capped at 64 MiB/process, 10 s per-call timeout.

### Fail-closed errors and limitations {#sealing-errors}

Sealing is **fail-closed** — requests that cannot be sealed are refused:
- `503 secret_seal_failed`: OpenViking < 0.5.7, unreachable/timeout (> 10 s), or > 1,024 new values.
- `400 secret_seal_invalid_request`: invalid/compressed JSON, legacy `functions`, or `background: true`.
- `502 secret_unseal_failed`: tool-call reference resolution failed.

> Scope: prevents accidental leakage, not a malicious model or compromised host; unstructured passwords must be registered once first.

## Next steps {#next-steps}

- [Connect clients & built-in tools](connect-clients.md) · [Manage in Studio](studio-management.md) · [Operations & troubleshooting](operations.md)
- [Gateway configuration reference](../../reference/config/gateway.md) · [Gateway Management API](../../reference/api/gateway.md)
