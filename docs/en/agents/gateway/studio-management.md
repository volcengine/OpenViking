---
description: "Manage OpenViking Gateway in Studio across all tabs: permissions, upstreams and routing, context profiles, gateway keys, overview metrics, and request logs."
---

# Manage OpenViking Gateway in Studio

Open Studio with your OpenViking API key (none needed in local dev mode) and select **OpenViking Gateway** in the sidebar. A standalone gateway serves its own gateway-only Studio at `/studio/`. Within an OpenViking account, **Upstreams** and **Profiles** are shared across users, while **Keys** and **Requests** belong to individual users (account admins and `root` see the whole account).

> **Note**: When `management_api: false` is set, gateway administration is disabled, standalone gateways stop serving Studio, and embedded Studio gateway pages return `404` on `/gateway/admin/access`.

## Studio tabs, permissions, and change timing {#studio-overview}

| Tab | Purpose | Scope |
| --- | --- | --- |
| **Overview** | Health metrics, cache hit rates, estimated cost, OpenViking status, degraded requests, and the **Get started** checklist before the first request. | Per user (admins/root: whole account) |
| **Upstreams** | Add, edit, reorder, test, and import model endpoints. | Shared by account |
| **Profiles** | Configure recall, saving, compaction, OpenViking tools, overrides, and secret sealing. | Shared by account |
| **Keys** | Issue and revoke gateway keys; admins/root can delete a user's gateway data. | Per user (admins/root: whole account) |
| **Requests** | Latest 1,000 request records with memory, tokens, saving status, issues, and resync. | Per user (admins/root: whole account) |
| **Connect** | Gateway address and copy-ready client snippets. | Same for everyone |

### Who can change what and unlocking editing {#who-can-change-what}

Write access to **Upstreams** and **Profiles** depends on whether the deployment sets a [gateway management key](operations.md#gateway-management-key) (`ovgm_…`):

| Studio action | No management key | Management key set |
| --- | --- | --- |
| View upstreams/profiles & select when issuing keys | Any signed-in user in account | Any signed-in user (secrets/headers hidden) |
| Add, edit, delete, or test upstreams/profiles | Any signed-in user in account | Requires unlocking (even for admins and `root`) |
| Import OpenViking VLM settings (embedded only) | `root` only (and local dev mode) | Requires unlocking |
| Issue gateway keys | Users for self; admins for account users; `root` after switching account | Same (management key adds no key-issuing rights) |

To unlock read-only tabs, click **Enter gateway management key**, paste the `ovgm_…` key, and click **Unlock**. Unlocking persists only in the current browser tab until you click **Lock**, close the tab, or the server key changes. See [Gateway API](../../reference/api/gateway.md) for the full access matrix.

### Get started checklist and Quick mode {#get-started-checklist}

Until the first request arrives, **Overview** shows a four-step **Get started** checklist (**Add an upstream**, **Create a context profile**, **Issue a gateway key**, **Connect a client**) and a one-click **Quick mode** card (**Get a key**). Quick mode reuses usable upstreams (enabled, gateway-held API key stored, at least one listed model/alias, not a blocked Coding Plan upstream) or imports OpenViking VLM settings if allowed, reuses or creates a `"Default"` profile, and issues a key.

### When changes take effect {#when-changes-take-effect}

Saved upstream and profile edits apply to every gateway key referencing them — no need to reissue keys:

| Change | When it takes effect |
| --- | --- |
| Upstream settings other than list order (API key, models, context windows, **Enabled**, **Allow OpenViking tools**) | Immediately, including ongoing conversations. |
| Upstream list order | New conversations only; ongoing conversations stay pinned while their upstream can serve them. |
| Context profile settings (except **Seal secrets** switches, which apply immediately) | New conversations only, to protect prompt caching. |
| Gateway keys | Immutable — issue a replacement key and revoke the old one. |

## Upstreams {#upstreams}

An upstream is a model service endpoint speaking exactly one API (**Anthropic Messages**, **Chat Completions**, or **Responses**). Because the gateway does not convert protocols, create one upstream per protocol your clients use.

### Add and configure an upstream {#add-an-upstream}

Click **Upstreams → Add upstream** and configure **Endpoint**, **Credentials**, **Models**, **Prices**, and **Routing**:

| Provider preset | Protocols | Default Base URL | Provider-specific behavior |
| --- | --- | --- | --- |
| **Generic** | All three | Enter manually | Supports **Send the key as** (`Authorization: Bearer`, `api-key`, `x-api-key`). |
| **Anthropic** | Anthropic Messages | `https://api.anthropic.com` | Sends both `x-api-key` and `Authorization: Bearer`. |
| **OpenAI** | Chat Completions, Responses | `https://api.openai.com/v1` | Standard Bearer auth. |
| **DeepSeek** | All three | `https://api.deepseek.com` (Anthropic: `…/anthropic`) | **Restore reasoning** on by default so thinking works with tools. |
| **Volcano Engine Ark** / **BytePlus ModelArk** | All three | `https://ark.cn-beijing.volces.com/api/v3` / `https://ark.ap-southeast.bytepluses.com/api/v3` (Anthropic: `…/api/compatible`) | Sends a fixed `prompt_cache_key` per conversation; flags `Cache parameters changed` if model/thinking/sampling/system/tools change. |

**Base URL joining rules**:
- **Chat Completions** appends `/chat/completions`; **Responses** appends `/responses` (bare domains do **not** get `/v1`, so OpenAI requires `…/v1`).
- **Anthropic Messages** appends `/v1/messages`; saving a Base URL ending in `/v1` is rejected.
- Trailing slashes are stripped; query strings (e.g. `?api-version=…`) are preserved and win on name clash.
- Common non-preset URLs: Azure OpenAI v1 (`https://RES.openai.azure.com/openai/v1`), Claude on Microsoft Foundry (`https://RES.services.ai.azure.com/anthropic`), Gemini OpenAI-compat (`https://generativelanguage.googleapis.com/v1beta/openai`), Zhipu (`https://open.bigmodel.cn/api/paas/v4` Chat / `…/api/v1` Responses), Ark Coding Plan (`…/api/coding/v3` or `…/api/coding`).
- **Exact endpoint**: turn off **Append protocol endpoint path** when the Base URL is already the full request URL (e.g., legacy Azure OpenAI `…/deployments/DEPLOYMENT/chat/completions?api-version=…` with `api-key` header). Exact-endpoint upstreams skip model-list and non-protocol routes.

**Credentials & Coding Plan keys**:
- **The gateway holds the API key** (default) stores the key write-only (leave blank when editing to keep it). **Each client sends its own key** requires `X-OpenViking-Upstream-Key` per request.
- Use `{api_key}` in the Base URL path/query (e.g., `?key={api_key}`) if a provider requires the key in the URL; never hardcode the raw key in the Base URL.
- **Extra headers** are write-only and overwrite matching client headers (`Host`, `Content-Length`, `Transfer-Encoding`, `Connection` disallowed). **Changing the Base URL clears stored API keys and header values.**
- Mark subscription endpoints with **This key is a Coding Plan or subscription key**; requests are rejected with `403 coding_plan_disabled` unless you explicitly also check **Allow this plan through the gateway**. Claude subscription tokens (`sk-ant-oat…`) are always rejected.

### Models, aliases, and price estimates {#models-and-prices}

- **Models**: empty accepts any model name (nothing added to `/gateway/v1/models`). On a saved upstream with a stored key and path appending on, click **Fetch models** to merge IDs from the provider's model list (single page, max 1 MiB; save afterwards).
- **Model aliases**: map client model names (e.g., Claude Code model names) to the upstream's model ID.
- **Context windows**: token window per post-alias model name (≥ 1,024); see [Set the model context window](connect-clients.md#context-window).
- **Prices** (optional, per million tokens): input and output required; cache-read and cache-write optional (default to input price); free **Currency** label (up to 16 chars, no cross-currency conversion). Lookup order: `upstream_calls[].model` → aliased model → client model. Calculated dynamically on read across `api_key`-authenticated main, tool-continuation, and compaction summary calls (`uncached_input = total_input - cache_read - cache_write`; Anthropic vs OpenAI input semantics normalized). Leave unset on subscription relays such as CPA. Upgrade all gateway replicas before saving `prices`, `currency`, or `failover`.

### Routing, failover, and X-OpenViking-Upstream-URL {#routing}

Drag rows (or use **Move up** / **Move down**) to set routing order (`priority` in the API; higher wins, ties broken by upstream ID). New conversations pick the first enabled upstream bound to the key matching protocol and model. An enabled upstream with an empty model list matches any model and shadows lower same-protocol upstreams.

**Routing switches**:
- **Enabled** (on): disabling moves active conversations to the next candidate (`Upstream switched`, one cache miss, drops Claude thinking).
- **Allow OpenViking tools** (on): disabling takes effect immediately, even in active conversations.
- **Restore reasoning the client drops** (on for DeepSeek/Ark/ModelArk): stores and replays `reasoning_content` / thinking blocks / reasoning items byte-for-byte.
- **Minimum cacheable prompt** (Ark/ModelArk, default 1,024 tokens): affects cache-eligibility reporting only.
- **Use the next upstream on failure (`failover`)** (off by default): switches to the next eligible stored-key upstream **before any response bytes reach the client** on:
  - connection failure or pre-response disconnect (`upstream_unreachable` / `upstream_disconnected`);
  - HTTP `402`, `429`, or `5xx`;
  - HTTP `403` with `AccountOverdueError`, `OperationDenied.ServiceOverdue`, or `InvalidSubscription`.
  - **Never** fails over on `upstream_timeout`, other `4xx`, mid-stream failures, tool-loop follow-up calls, passthrough/blocked upstreams, or `/v1/responses/{id}`. Conversations remain pinned to their original upstream for subsequent turns (flagging switched turns **Failed over** / **Upstream switched**). Upgrade all replicas before enabling `failover`.

**Per-request upstream selection (`X-OpenViking-Upstream-URL`)**: pass a configured upstream's exact **Base URL** (trailing `/` ignored) to restrict routing to bound upstreams with that Base URL (or matching `default_upstreams` for OpenViking keys). Unconfigured/unbound URLs return `403 upstream_url_not_allowed`; switching URLs mid-conversation flags **Upstream switched**.

**Blocked upstreams**: rows labeled **Key missing** (`401`) or **Requests blocked** (`403` Coding Plan) still participate in routing and fail requests (bypassing failover) — fix or disable them.

### Test, import from OpenViking, and custom upstreams {#import-and-custom-upstreams}

- **Test & Delete**: **Test** checks connectivity (**Connected**) and sends a small billable generation request (**Model works**, using saved settings only; hidden without write access or stored key). Upstreams bound to keys cannot be deleted — disable them or revoke those keys first.
- **Import from OpenViking** (embedded only): imports `ov.conf` VLM credentials into upstreams (marking `/coding` or `/plan` paths as Coding Plan needing approval; importing Azure OpenAI as exact endpoints). Re-importing refreshes URL/credentials/protocol/headers while preserving name, enabled state, order, models, aliases, context windows, Coding Plan approval, and failover.
- **Deployment `default_upstreams`**: operators can define `default_upstreams` in config for direct OpenViking-key clients when an account has zero stored upstreams (not shown in Studio; keep IDs stable; inject secrets via `"api_key": "$VAR"`).
- **Custom upstreams**: add proxies like LiteLLM, new-api (billing/quotas/load balancing), or [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (Codex ChatGPT subscription) as *Generic* upstreams.

## Context profiles {#context-profiles}

A context profile groups four sections (**Recall memory**, **Save conversations**, **Long conversations**, **OpenViking tools**) plus **Let clients override settings** and **Seal secrets**. Direct OpenViking-key clients use the account's `default` profile (or deployment `default_profile`). Use **Create with recommended settings**, **Duplicate**, or **Reset to recommended** on the **Profiles** tab; profiles bound to keys cannot be deleted.

### Recall memory and recall summary {#recall-memory}

| Setting | Default | Purpose |
| --- | --- | --- |
| **User profile / Soul at conversation start** | Both On | Injects `profile.md` and `soul.md` (soul is added whole outside budgets). |
| **Opening context budget** | `4,000` tokens | Caps profile + memory/skill catalogs (skills ≤ 25%; `0` omits profile/catalogs). |
| **Show recall summary** | Off | Prepends a model-invisible summary line to replies (stripped on replay and never saved). |
| **Sources** | Memories, resources, skills | Scopes searched during recall. |
| **Budget per message / per context window** | `1,600` / `30,000` tokens | Caps injected memory (`0` window budget disables recall; min message budget `64`). Window budget resets on compaction. |
| **Relevance threshold / Time limit** | `0.35` / `2 s` | Min score (`0`–`1`) and max recall wait. |
| **Advanced**: **Query length** / **Peer scope** / **Limit by category** | `8,000` chars / All peers, current first / Off | Query truncation (< 3 chars skipped), peer isolation (`all` vs `actor`), and per-category caps (events, entities, preferences, experiences, resources, skills). |

Example output when **Show recall summary** is enabled:

```text
> OpenViking context: soul, user profile, memory index, skill list, earlier sessions
> OpenViking recall: 4 items (3 memories, 1 resource) — booking_duplicate_handling, user_lang_pref, +2 more
```

### Save conversations and commit modes {#save-conversations}

| Setting | Default | Purpose |
| --- | --- | --- |
| **Commit when idle for** | `1,800` s | Idle duration after the last finished turn before committing everything left. |
| **Commit after** | `100,000` tokens | Uncommitted token threshold triggering an immediate commit at turn end. |
| **Keep recent messages** | `10` | Recent individual messages kept in the session on a **Commit after** commit (idle commits archive everything). |

- **Default (gateway-managed commit)**: works on any OpenViking server. Idle commit deadlines and key record IDs are persisted in gateway storage and scanned every minute by any replica (surviving restarts; retries every minute on transient failure, drops on HTTP 401/403/404 or if the key was revoked/expired).
- **OpenViking auto-commit (`openviking_auto_commit: true`)**: writes the three settings into `auto_commit_policy`. Requires `memory.session_auto_commit.enabled: true` (`idle_enabled` on 0.4.x) on the server for idle commits, enforces a 300 s minimum, and with `idle_backend: local` may lag up to `check_interval_seconds` (default 600 s). Right after enabling it, idle commits that were already waiting are still made by the gateway (because OpenViking does not commit those sessions until another turn is saved) **only while their key record still holds the key**: in this mode the record of an OpenViking key used directly stores no key and loses it at its next renewal, and any commit whose record has no key is dropped.
- **Memory types**: on OpenViking 0.5.0+, sessions inherit the user's memory policy (with `enable_working_memory=false` on gateway commits). To restrict extracted types per profile, set `capture_memory_types` (e.g. `["preferences","events"]`, or `[]` to save without extracting) via the management API or `X-OpenViking-Context`; Studio preserves it on save.

For **Long conversations** and **OpenViking tools** sections, see [Connect clients & built-in tools](connect-clients.md#openviking-tools) and [Long conversations](connect-clients.md#long-conversations).

### Client overrides and secret sealing {#client-overrides}

- **Let clients override settings** (`client_overrides`, on by default): lets clients send `X-OpenViking-Context: {"recall":false,"max_tokens":800}` on a conversation's first request using field names from [Gateway configuration](../../reference/config/gateway.md). Cannot override `name`, `client_overrides`, `seal_secrets`, or `enroll_tool_secrets`; tool access only narrows, and limits (`tool_max_rounds`, `tool_timeout_seconds`, `tool_result_bytes`, `tool_total_seconds`, `tool_total_tokens`, `recall_timeout`) only go down (a higher value or `null` keeps the profile's limit). Returns `403 context_override_not_allowed` when off, or `400 context_override_invalid` on unknown/out-of-range fields. Turn off on locked-down profiles.
- **Seal secrets** (`seal_secrets`) & **Also store secrets found in tool output** (`enroll_tool_secrets`): both off by default, take effect immediately, and fail closed. See [Secret sealing](overview.md#seal-secrets).

## Gateway keys {#gateway-keys}

### Issue, restrict, and revoke keys {#issue-a-key}

1. On **Keys**, click **Issue key**.
2. Set a descriptive **Name** (e.g., `Alice · Claude Code`), select **Who is this for?**, pick one **Context profile**, select at least one **Upstream**, and optionally fill **Allowed models** (client-sent names/aliases; restricting models also requires every request to name a model and send an uncompressed body).
3. Click **Issue key** and copy the `ovgw_…` value immediately — it is shown only once (gateway stores only its hash and prefix).

Key behavior and lifecycle:
- **Who you can issue for**: users issue for themselves; account admins issue for any user in their account; `root` switches account in the sidebar first (root API keys cannot be bound, except local dev `default/default`). When OpenViking hashes API keys (`encryption.api_key_hashing.enabled`), paste the target user's API key directly.
- **Default peer**: set `default_peer_id` when issuing via the [Gateway API](../../reference/api/gateway.md) (not yet shown in Studio).
- **One key per person**: shared keys share the bound user's memory.
- **Immutable & user-owned conversations**: keys cannot be edited (issue a new key and revoke the old one); a replacement key for the same user continues existing conversations seamlessly.
- **Revoking & OpenViking key rotation**: revoking stops access immediately and drops pending gateway-managed idle commits, but keeps state/logs until deleted or expired. If a user's OpenViking API key is regenerated or the user is deleted, the gateway detects it within ~30 s on a subsequent request and deletes bound gateway keys (transient OpenViking outages do not delete keys).

### Use OpenViking API keys directly {#openviking-keys}

When `openviking_keys: true` is configured (off by default), clients can pass any non-`ovgw_` user/admin OpenViking API key directly (root keys rejected). It uses the account's `default` profile, all enabled upstreams, and all models, and its record is renewed while in use for `session_ttl_seconds` (re-verified on the next request if expired; stores no key when `openviking_auto_commit: true`; revoke by regenerating the key in OpenViking).

With `tenancy: key` (requires `management_api: false`, `default_upstreams`, and `default_profile`), each OpenViking key receives an isolated partition (`"k_" + sha256("openviking\0" + key)`), even when account/user IDs match; rotating the key starts a fresh partition.

### Delete a user's gateway data {#delete-user-data}

Account admins or `root` can open the **…** menu on any of a user's keys → **Delete this user's gateway data…**. This immediately revokes all of that user's gateway keys and deletes their gateway conversation state and request logs without affecting memories or sessions already stored in OpenViking.

## Overview and request logs {#overview-and-requests}

Both **Overview** and **Requests** read stored metadata-only records (kept 30 days by default). With `request_log_sink: "stdout"`, new records go only to stdout and do not appear in Studio; see [Monitoring](operations.md#monitoring).

### Overview cards, estimated cost, and cache warnings {#overview-tab}

**Overview** summarizes up to `request_log_limit` recent records (default 10,000):
- **Requests** & **Memory entries recalled** (count + average search latency).
- **First-call cache hit rate** (primary health indicator — should match direct provider caching) & **Within-turn cache hit rate**.
- **OpenViking** (**Connected**, **Degraded**, or **Starting**, server version, and count of conversations whose latest finished turn failed to save) & **Degraded requests** (click **Show in Requests** to filter issues).
- **Estimated cost** (shown when upstream prices are configured): totals by currency and model (`Today` if loaded records cover local midnight, else `Recent N requests`), plus **Usage reported** coverage (2xx API-key model calls reporting main-call usage).
- **Cache miss warnings**: flags conversations whose last 3 calls sent ≥ 32,000 input tokens < 5 minutes apart with `0` cached tokens (streaks reset on compaction, upstream/model switch, or tool availability changes).

### Request log, filters, and request types {#requests-tab}

**Requests** shows the latest 1,000 records (auto-refreshing every 30 s on page 1), including gateway-refused requests after key confirmation. Filter by **All**, **New messages**, **Tool steps**, **Issues** (degraded, save-failed, HTTP ≥ 400, or seal errors), or **Request type**; search by model, conversation ID (hashed in-browser, requires HTTPS or localhost), request ID, key name/prefix, or upstream name.

**Memory** column notation: `+3` (3 recalled entries + latency), `↺ 4` (memory replayed on 4 earlier messages), or **Recall failed**. Expand any row to inspect conversation ID, upstream/failover chain, tokens, estimated cost, recall result, context window/compaction, saving session, OpenViking tools/skip reason, secret sealing counts, and `X-OpenViking-Context` override field names.

| Request type | Recall & replay | Saved? |
| --- | --- | --- |
| **New message** | Searches once + replays earlier memory | Yes, when reply ends turn |
| **Tool step** | Replays earlier memory | Yes, when turn finishes |
| **Housekeeping** | Replays earlier memory (title/summary/compaction/custom client rules) | No (except history before Claude Code/Codex mid-turn compaction) |
| **Sub-agent** | Replays earlier memory | No |
| **Token count** | Replays earlier memory (`/gateway/v1/messages/count_tokens`) | No |
| **Forwarded** | None (non-model paths, stateful Responses, compressed/unsafe bodies) | No |

### Saving status and resyncing a conversation {#saving-status}

**Saving** shows **On** (`active`), **Off** (`disabled`), or **Failed** (`failed`, single attempt with 30 s timeout; next finished turn backfills if history is unchanged). Hover or expand for reason codes: `openviking_http_401`, `openviking_unavailable`, `openviking_timeout`, `openviking_circuit_open`, `openviking_http_<status>` / `openviking_<CODE>`, `save_timeout`, `save_failed`, or `manual_reset`.

To force a full re-save into a brand-new OpenViking session (e.g., after resolving persistent save failures), expand a record with a non-revoked key on **Requests** → **Resync conversation…** → **Resync**. On the conversation's next finished turn, the gateway writes the full history to a new session (existing data stays in the old session, so some memories may be extracted twice).

## Next steps {#next-steps}

- [Operations & troubleshooting](operations.md): deploy, scale, monitor, and resolve any Studio warnings or error codes.
- [Connect clients & built-in tools](connect-clients.md): configure clients, OpenViking tools, and compaction.
- [Gateway configuration reference](../../reference/config/gateway.md) and [Gateway API](../../reference/api/gateway.md).
