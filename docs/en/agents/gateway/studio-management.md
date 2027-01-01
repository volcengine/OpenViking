---
description: "Manage OpenViking Context API in Studio: permissions, upstreams and failover, context profiles, gateway keys, overview metrics, and request logs."
---

# Manage OpenViking Context API in Studio

Sign in to Studio with your OpenViking API key (none in local dev) and open **Context API** (standalone serves `/studio/`). Within an account, **Upstreams** and **Profiles** are shared; **Keys** and **Requests** are per user (admins/`root` see the whole account).

> Setting `management_api: false` disables Studio management.

## Studio tabs, permissions, and change timing {#studio-overview}

| Tab | Purpose | Scope |
| --- | --- | --- |
| **Overview** | Request volume, first-call cache hit rate, estimated cost, OpenViking health, degradations | Per user (admins/`root`: account) |
| **Upstreams** | Add, order, test, and import model endpoints | Shared by account |
| **Profiles** | Recall, saving, compaction, OpenViking tools, overrides, secret sealing | Shared by account |
| **Keys** | Issue/revoke gateway keys; delete a user's gateway data | Per user (admins/`root`: account) |
| **Requests** | Latest 1,000 request records, issues, and conversation resync | Per user (admins/`root`: account) |
| **Connect** | Gateway URL and copy-ready client snippets | Same for all |

### Who can change what and unlocking editing {#who-can-change-what}

- **Upstreams and profiles**: every account user can view them. To edit, click **Enter gateway management key** and paste the `ovgm_…` key (even as admin or `root`; valid for the current browser tab). If the deployment has no key, they stay read-only until the operator [sets one](operations.md#gateway-management-key). Local dev mode needs no key.
- **Gateway keys**: users issue keys for self, admins for account users. The management key plays no part here.

### Get started checklist and Quick mode {#get-started-checklist}

Before the first request, **Overview** shows a 4-step checklist and one-click **Quick mode** (reuses/imports an upstream → creates default profile → issues a key).

### When changes take effect {#when-changes-take-effect}

| Change | Effective timing |
| --- | --- |
| Upstream settings (key, models, windows, enabled, allow tools) & **Seal secrets** | Immediately, including active conversations |
| Upstream order & all other profile settings | New conversations only (protects prompt caching) |
| Gateway keys | Immutable — issue a new key and revoke the old one |

## Upstreams {#upstreams}

Each upstream speaks one API (Anthropic Messages, Chat Completions, or Responses). Create one upstream per protocol your clients use.

### Add and configure an upstream {#add-an-upstream}

Pick a **Provider**, then a **Plan** if it has several and a **Protocol**. Studio fills in the Base URL, a name and, where the provider keeps it elsewhere, the model list URL; then paste the key from the linked API-key page. Choose **Custom** for a proxy, a self-hosted model, or a provider not listed, and enter the address yourself. To add a provider to the list, see the [provider catalog](https://github.com/volcengine/OpenViking/blob/main/docs/images/providers/README.md).

The provider also sets its family (under **Advanced settings**, where you can choose it for Custom), which decides special handling:

| Provider family | Special behavior |
| --- | --- |
| **Generic / Anthropic / OpenAI** | None |
| **DeepSeek** | **Restore reasoning** on by default |
| **Volcano Engine Ark / BytePlus ModelArk** | **Restore reasoning** on by default; fixed `prompt_cache_key` per conversation |

Key rules:
- **Path joining**: Chat appends `/chat/completions`, Responses `/responses` (never auto-adds `/v1`), Anthropic `/v1/messages` (rejects trailing `/v1`). Disable **Append protocol endpoint path** for full URLs (e.g., legacy Azure deployments).
- **Credentials**: keys and extra headers are write-only; **editing Base URL, or setting a new Model list URL, clears stored keys and headers**, and changing the provider or Base URL resets the Model list URL. The key is sent as `Bearer`, plus `x-api-key` for Anthropic Messages, unless you change **Send the key as**. Put `{api_key}` in URLs instead of raw keys.
- **Coding Plan / subscriptions**: coding plans are marked for you (mark other subscription keys yourself); explicitly check **Allow this plan through the gateway** (else `403 coding_plan_disabled`). Claude subscription tokens (`sk-ant-oat…`) are always rejected.

### Models, aliases, and price estimates {#models-and-prices}

- **Models / aliases / windows**: empty accepts any model (or click **Fetch models**); aliases map client names to upstream IDs; set windows by post-alias model name ([Context window](connect-clients.md#context-window)).
- **Prices (optional, per 1M tokens)**: input/output + optional cache rates (leave blank on subscription relays); computed dynamically for `api_key` main, tool-continuation, and compaction calls.

### Routing, failover, and X-OpenViking-Upstream-URL {#routing}

- **Ordering**: top-down (`priority` descending) picks the first enabled, bound upstream matching protocol and model (an empty model list shadows lower same-protocol upstreams).
- **Unlisted models (`accept_unlisted`, API only)**: the upstream also serves models it does not list, only when no other bound upstream lists or accepts the model; failover stays among such upstreams and also covers `404`.
- **Failover (`failover`, off by default)**: switches to the next stored-key upstream **only before any response bytes reach the client** on connection errors, `402`/`429`/`5xx`, or overdue `403` (**never** on timeouts, other `4xx`, mid-stream, or tool-loop follow-ups; subsequent turns still try the original upstream first).
- **Per-request routing**: pass `X-OpenViking-Upstream-URL` with an exact bound Base URL (`403 upstream_url_not_allowed` otherwise). Blocked/key-missing upstreams fail requests directly without failover.

### Test, import from OpenViking, and custom upstreams {#import-and-custom-upstreams}

- **Test & delete**: **Test** checks connectivity + a tiny billable call; bound upstreams cannot be deleted.
- **Import from OpenViking** (embedded only): syncs `ov.conf` VLM credentials while preserving name, order, models, aliases, and failover on re-import.
- **Default & custom**: configure `default_upstreams` (`"$VAR"` secrets) for keyless accounts; add LiteLLM, new-api, or CLIProxyAPI as *Custom* upstreams.

## Context profiles {#context-profiles}

Direct OpenViking-key clients use the account's `default` profile; bound profiles cannot be deleted. See [Built-in tools](connect-clients.md#openviking-tools) and [Long conversations](connect-clients.md#long-conversations) for those sections.

### Recall memory and recall summary {#recall-memory}

| Setting | Default | Purpose |
| --- | --- | --- |
| **User profile / `soul.md`** | Both On | Injected at start (`soul.md` outside budgets; **Opening budget** 4,000 tokens) |
| **Show recall summary** | Off | Prepends a model-invisible recall summary line |
| **Message / window budget** | `1,600` / `30,000` tokens | Window `0` disables recall; resets on compaction |
| **Threshold / time limit** | `0.35` / `2 s` | Min score and max recall wait |
| **Advanced** | `8,000` chars / `all` peers / no caps | Query length, peer scope (`all` vs `actor`), per-category caps |

### Save conversations and commit modes {#save-conversations}

| Setting | Default | Purpose |
| --- | --- | --- |
| **Commit when idle for** | `1,800` s | Commits remaining messages after idle duration |
| **Commit after / Keep recent** | `100,000` tokens / `10` msgs | Immediate commit threshold keeping recent N messages |

- **Gateway-managed (default)**: works on any server; deadlines persist in gateway storage and scan every minute across replicas.
- **OpenViking auto-commit (`openviking_auto_commit: true`)**: delegates via `auto_commit_policy` (idle commits require `memory.session_auto_commit.enabled: true`, min 300 s). Direct OpenViking key records store no key in this mode.
- **Memory types**: inherits user policy by default (`enable_working_memory=false`); override per profile via `capture_memory_types` (`[]` saves without extracting).

### Client overrides and secret sealing {#client-overrides}

- **`client_overrides` (on by default)**: first request may pass `X-OpenViking-Context` (cannot alter sealing; tools and caps can only narrow; returns `403` when off).
- **`seal_secrets` / `enroll_tool_secrets`**: off by default, immediate, fail-closed ([Secret sealing](overview.md#seal-secrets)).

## Gateway keys {#gateway-keys}

### Issue, restrict, and revoke keys {#issue-a-key}

1. **Keys → Issue key**: set name, user, profile, ≥ 1 upstream, and optional **Allowed models** (requires uncompressed JSON with explicit model).
2. Copy `ovgw_…` immediately (shown once; gateway stores hash only).
3. **Lifecycle**: immutable (replacement keys continue existing conversations); paste target user's key manually when API key hashing is enabled; rotating/deleting the OpenViking key auto-deletes bound gateway keys within ~30 s.

### Use OpenViking API keys directly {#openviking-keys}

With `openviking_keys: true`, clients may pass non-root user/admin OpenViking keys directly (uses `default` profile + all enabled upstreams). Combine with `tenancy: key` (`management_api: false` + defaults) for strict per-key isolation.

### Delete a user's gateway data {#delete-user-data}

Admins or `root` can open **Keys → … → Delete this user's gateway data…** to revoke keys and wipe gateway state/logs without touching OpenViking memories.

## Overview and request logs {#overview-and-requests}

Reads stored metadata logs (30-day default retention; `request_log_sink: "stdout"` bypasses Studio).

### Overview cards, estimated cost, and cache warnings {#overview-tab}

Summarizes up to `request_log_limit` records (default 10,000): request volume & recall latency, **First-call cache hit rate** (primary health metric), OpenViking status & failed saves, estimated cost, and **Cache miss warnings** (3 consecutive calls ≥ 32k tokens within 5 min with 0 cached tokens).

### Request log, filters, and request types {#requests-tab}

Shows latest 1,000 records (30 s auto-refresh) with filters (**Issues**, **Request type**) and search (model, conversation, upstream). **Memory** notation: `+3` (recalled), `↺ 4` (replayed), or failed.

| Request type | Recall & replay | Saved? |
| --- | --- | --- |
| **New message** | Search + replay | Yes, at turn end |
| **Tool step** | Replay only | Yes, when turn finishes |
| **Housekeeping / Sub-agent / Token count** | Replay only | No (except pre-compaction history) |
| **Forwarded** | None | No |

### Saving status and resyncing a conversation {#saving-status}

**Saving** shows **On**, **Off**, or **Failed** (hover for reason code; next finished turn backfills). Expand any row → **Resync conversation…** to rewrite full history into a fresh OpenViking session on the next turn.

## Next steps {#next-steps}

- [Operations & troubleshooting](operations.md) · [Connect clients & built-in tools](connect-clients.md) · [Gateway configuration reference](../../reference/config/gateway.md)
