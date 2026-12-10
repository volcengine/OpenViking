---
description: Look up every OpenViking Gateway configuration field, environment variable, context profile setting and upstream setting.
---

# OpenViking Gateway configuration reference

This page is for operators editing `ov.conf`, `gateway.conf` or environment variables, and for anyone mapping a Studio label to its management API name. Every table gives the name, default and accepted values; what a setting does and when to change it are on the feature page linked from each section.

## Where the settings live {#configuration-reference}

An embedded and a standalone gateway share most fields; they differ in which file holds them and how you create it. The **Form** column under [Gateway fields](#gateway-fields) marks the fields that only one form uses.

| | Embedded | Standalone |
| --- | --- | --- |
| File | The `gateway` section of `ov.conf` | The root of `gateway.conf`, with no `gateway` wrapper |
| Created by | `openviking-server init` | `openviking-gateway init` |
| Which file is read | The server's own `ov.conf` | `--config` or `OPENVIKING_GATEWAY_CONFIG_FILE`, which must point to an existing file; otherwise the first of `~/.openviking/gateway.conf` and `/etc/openviking/gateway.conf` that exists |
| Host, port and workers | Come from the server | The `host`, `port` and `workers` fields |

`OPENVIKING_CONFIG_FILE` only selects the server's configuration; it never points a standalone gateway at a file.

## Gateway fields {#gateway-fields}

| Field | Form | Default | Accepted values | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | Embedded | `false` | | Turns the gateway on inside the server |
| `openviking_url` | Standalone | — (required) | HTTP(S) URL | Address of the OpenViking Server |
| `host` | Standalone | `127.0.0.1` | | Listen address |
| `port` | Standalone | `1935` | 1–65,535 | Listen port |
| `workers` | Standalone | `1` | 1–64 | Worker processes |
| `log_path` | Standalone | empty | File path | Write the application log using the common UTC text format to this rotating file (256 MiB, four old files) instead of stderr; needs `workers: 1`. See [Monitoring](../guides/22-gateway-operations.md#monitoring) |
| `keep_alive_seconds` | Standalone | `75` | More than 0 | Seconds to keep an idle HTTP connection open between requests; set it above the load balancer's backend idle timeout |
| `public_url` | Both | empty | HTTP(S) URL, without `/gateway` | The external address clients use; the gateway appends `/gateway` itself. When empty, an embedded gateway uses the server's public address; with neither, setup guides use the request's origin, and MCP file uploads and downloads do not work unless `mcp_file_links` is `direct`. See [Public address](../guides/22-gateway-operations.md#public-address) |
| `mcp_file_links` | Both | `proxy` | `proxy`, `direct` | How links from the MCP upload and download tools reach the client. `proxy` rewrites them to `public_url` plus `/gateway/uploads` or `/gateway/downloads` and needs `public_url`. `direct` passes OpenViking's links through unchanged and needs the server's `OPENVIKING_PUBLIC_BASE_URL` (or `server.public_base_url`) to be reachable by the client |
| `storage_path` | Both | `~/.openviking/gateway` | | Local storage directory |
| `storage` | Both | Both ports `sqlite` | See [Storage providers](#storage) | Per-port providers and one shared Redis connection |
| `encryption` | Standalone | not set (plain text) | Same fields as the `encryption` section of `ov.conf` | Encrypts stored data; see [Encryption](../guides/22-gateway-operations.md#encryption). Embedded gateways use the server's section |
| `management_api` | Both | `true` | `true`, `false` | Registers the gateway administration routes; disabling it also removes the standalone OpenViking admin proxy and Studio. Model routes and `/health` remain available |
| `management_key` | Both | empty | At least 32 characters | Optional [gateway management key](../guides/22-gateway-operations.md#gateway-management-key) |
| `openviking_keys` | Both | `false` | `true`, `false` | Lets clients use a user's OpenViking API key in place of a gateway key, with the account's default context profile and every enabled upstream; see [Use an OpenViking API key directly](09-gateway-keys.md#openviking-keys) |
| `tenancy` | Both | `account` | `account`, `key` | Partitions OpenViking-key requests by account or by key; `key` requires `management_api: false` |
| `default_upstreams` | Both | `{}` | Object mapping stable IDs to [upstream settings](#upstream-settings) | Upstreams for OpenViking keys when the account stores none; see [Deployment default upstreams](07-upstreams.md#deployment-default-upstreams) |
| `default_profile` | Both | Built-in profile defaults | [Context profile settings](#context-profile-settings) | Used when the account has no profile with the ID `default`; also the initial profile seeded in embedded dev mode |
| `min_server_version` | Both | `0.4.16` | Version string | Lowest OpenViking Server version a standalone gateway accepts |
| `session_ttl_seconds` | Both | `86400` (1 day) | 3600 or more | Seconds of inactivity before a conversation expires; also the fixed lifetime of cached OpenViking keys and their user records. [Retention](11-security-and-data.md#retention) says what a conversation continued after that loses. |
| `response_ttl_seconds` | Both | `2592000` (30 days) | 60 or more | Seconds to remember which upstream created a Responses response |
| `request_log_sink` | Both | `store` | `store`, `stdout`, `file` | Write request logs to storage, as one flushed JSON line per record on stdout, or as the same lines to `request_log_path` from a background thread; see [Monitoring](../guides/22-gateway-operations.md#monitoring). The `file` sink needs one worker process: `workers: 1` standalone, one server worker embedded |
| `request_log_path` | Both | empty | File path | File for the `file` sink; required with it |
| `request_log_rotation_interval_hours` | Both | `1` | 1 or more | Hours after which the `file` sink rotates its file, as the server's [usage log](../guides/01-configuration.md#usage-reporter) does; old files are named after the UTC hour they started, such as `requests.jsonl.2026-01-31_13`. The parent directory is created if missing |
| `request_log_backup_count` | Both | `168` | 0 or more | Old `file` sink files kept; `0` keeps all |
| `request_log_limit` | Both | `10000` | 1 or more | Maximum records read for an overview; also Redis's retained request-log count per account. SQLite writes are not trimmed by this count. Each overview read scans the loaded records. For capacity planning, roughly 10 MB per 10,000 Redis records is a starting estimate; actual size depends on per-call metadata. Does not retain stdout/file logs |
| `snapshot_interval_seconds` | Both | `0` | 0 or more | Seconds between [status lines](../guides/22-gateway-operations.md#status-line) with this process's counters. `0` writes none |
| `trusted_host_headers` | Both | `false` | `true`, `false` | Record `X-OpenViking-Resource-Id` and `X-OpenViking-Request-Source` from a service in front of the gateway as `resource_id` and `request_source`, and honour `X-OpenViking-Probe`; the resource ID also keys OpenViking circuits, the tool list and the sealed-secret cache; see [Host integration contract](../guides/22-gateway-operations.md#host-integration-contract). Turn it on only when clients cannot reach the gateway directly; see [Headers from a host](11-security-and-data.md#headers-from-a-host) |
| `host_routing` | Both | `false` | `true`, `false` | Take each request's upstreams and context profile fields from the `X-OpenViking-Upstreams` and `X-OpenViking-Profile` headers a service in front of the gateway sends, and serve `/gateway/host/upstreams/test` and `/gateway/host/upstreams/models`. Requires `trusted_host_headers: true` and `management_api: false`. See [Upstreams and profile from the host](../guides/22-gateway-operations.md#host-routing) and [its security requirements](11-security-and-data.md#host-routing) |
| `log_retention_days` | Both | `30` | 1 or more | Days to keep request logs in storage; stdout and file retention is managed by the log collector |
| `max_body_bytes` | Both | `268435456` (256 MiB) | 1,024 or more | Size limit for requests and uploads, in bytes |
| `upstream_timeout_seconds` | Both | `600` | More than 0 | Seconds the gateway waits on the provider: for a reply to start (connecting, sending the request, receiving the headers), and then for each further part of the reply. A reply that keeps arriving is not cut off, however long it runs. When the wait runs out the client gets 504 `upstream_timeout`, or an error event at the end of a stream that has started |
| `upstream_egress` | Both | `any` | `any`, `public` | `public` requires HTTPS. It checks IP literals when saving upstreams and loading defaults, then checks the URL and DNS answers at connection time. A blocked model request returns 403 `upstream_address_blocked`. See [Upstream addresses](11-security-and-data.md#upstream-egress) |
| `upstream_egress_exempt_hosts` | Both | `[]` | Array of exact ASCII DNS hostnames | In `public` mode, these names may resolve to non-public addresses. Matching ignores case and one trailing dot. Entries apply to the named host only. IP literals, wildcards, URLs and ports are invalid. A listed name is exempt on every port and for every address its DNS answer returns, loopback and link-local included, so list only names whose DNS you control. HTTPS and certificate verification still apply. |
| `prepare_timeout_seconds` | Both | `0` | 0 or more | Seconds the gateway may spend adding memory to a request (session lookup, recall, profile, tools) before it forwards the request without memory, flagged `prepare_timeout`. A compaction summary call does not count. `0` means no limit |
| `summary_timeout_seconds` | Both | `0` | 0 or more | Total seconds for one compaction summary call; see [How the summary is written](05-long-conversations.md#how-the-summary-is-written). `0` means `upstream_timeout_seconds` |
| `openviking_budget_seconds` | Both | `0` | 0 or more | One deadline per request, counted from its arrival, for the key check, recall, the profile and the tool list; see [OpenViking is degraded](12-troubleshooting.md#openviking-is-degraded). `0` keeps each call's own timeout |
| `openviking_breaker_failures` | Both | `0` | 0 or more | Consecutive unanswered OpenViking calls for one account (one resource, with a trusted `X-OpenViking-Resource-Id`) after which its requests skip OpenViking for `openviking_breaker_seconds`; then one trial call decides. `0` turns this off |
| `openviking_breaker_seconds` | Both | `30` | More than 0 | How long an account's OpenViking calls are skipped before a trial call |
| `health_interval_seconds` | Both | `60` | 1 or more | Seconds between OpenViking status checks |
| `openviking_auto_commit` | Both | `false` | `true`, `false` | Leave committing saved conversations to OpenViking's session auto-commit instead of the gateway; its idle commit needs `memory.session_auto_commit.enabled: true` on the OpenViking server. With it on, the records of OpenViking keys used directly store no key. See [Save conversations](08-context-profiles.md#save-conversations) |
| `max_inflight_requests` | Both | `0` | 0 or more | Model requests one process serves at once; a request above it gets HTTP 503 `gateway_overloaded`. `0` sets no limit; see [Scaling](../guides/22-gateway-operations.md#scaling) |
| `client_rules` | Both | `{}` (packaged rules only) | See [Client rules](#client-rules) | Text added to or removed from what the gateway recognizes as housekeeping requests and client-inserted messages |

For example, a standalone `gateway.conf` can route OpenViking keys before any account is configured:

```json
{
  "openviking_url": "http://openviking:1933",
  "openviking_keys": true,
  "default_upstreams": {
    "ark-chat": {
      "name": "Ark Chat",
      "protocol": "chat",
      "base_url": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "$ARK_API_KEY",
      "models": ["your-model-id"]
    }
  },
  "default_profile": {"max_tokens": 2400}
}
```

## Storage providers {#storage}

The default is local SQLite, with no external service. `storage.kernel` and `storage.management` each select `sqlite` or `redis`; Redis ports share one client and the settings in `storage.redis`. Install `pip install "openviking[expiry]"` for Redis; the official image already includes it. Standalone Redis and Redis Cluster are tested. Sentinel configuration is accepted but is not covered by gateway CI.

```json
{
  "storage": {
    "kernel": "redis",
    "management": "redis",
    "key_prefix": "ovgw:",
    "redis": {
      "mode": "standalone",
      "endpoints": ["rediss://redis.example.com:6379"],
      "username": "gateway",
      "password_env": "OPENVIKING_GATEWAY_REDIS_PASSWORD",
      "pool_size": 32,
      "command_timeout_ms": 5000
    }
  },
  "session_ttl_seconds": 604800
}
```

`OPENVIKING_GATEWAY_STORAGE` accepts the same `storage` object as JSON. Inject the password through the named environment variable, for example from a Kubernetes Secret. `key_prefix` defaults to `ovgw:` and cannot contain `{`, `}`, `*`, `?`, `[`, `]` or `\`; every key starts with that prefix plus `v1:`. Give separate deployments different prefixes.

`storage.redis` reuses OpenViking's `RedisCacheConfig`: `mode`, `endpoints`, `username`, `password_env`, legacy `password`, `db`, `pool_size`, `connect_timeout_ms`, `command_timeout_ms`, `default_ttl_seconds`, `tls_insecure_skip_verify`, and the Sentinel fields `master_name`, `sentinel_username`, `sentinel_password_env`, `sentinel_password`. The shared command timeout defaults to 5000 ms and must be greater than zero; `default_ttl_seconds` does not set gateway retention. URLs contain only a scheme, host and port; use the dedicated credentials and `db` fields. For Cluster use `mode: "cluster"`, multiple seed endpoints and `db: 0`. TLS follows the `rediss://` scheme. For a private CA, mount its certificate and set `SSL_CERT_FILE` to its path (with Helm, use `extraVolumes` and `extraVolumeMounts`).

Give the gateway its own Redis instance with `volatile-lru` eviction and AOF; the `redis.conf` settings and what to monitor are in [Redis memory policy](../guides/22-gateway-operations.md#redis-memory-policy).

Create an ACL user with the following command, replacing the password and prefix. Run it on **every Cluster node**, because ACLs are not replicated between nodes:

```bash
redis-cli ACL SETUSER gateway reset on '>replace-with-secret' '~ovgw:*' \
  +@read +@write +@scripting +@connection +@transaction +ping +time +scan +unlink
```

For Cluster also grant `'+cluster|slots' '+cluster|shards'`. `+time` is required by Lua scripts. These permissions and prefix isolation are exercised in CI. Application commands do not retry after connection errors because a failed write may already have reached Redis.

## Environment variables {#environment-variables}

Every gateway field can be set as an environment variable named `OPENVIKING_GATEWAY_` plus the field name in upper case, in both forms:

```bash
OPENVIKING_GATEWAY_PUBLIC_URL=https://ov.example.com
OPENVIKING_GATEWAY_MANAGEMENT_KEY='<management-key>'
```

- **Environment variables override the file.** A non-empty variable wins over the value in the file; an empty variable counts as unset.
- Values that start with `tcp://` or `udp://` are ignored, so the variables Kubernetes sets for a Service named `openviking-gateway` (such as `OPENVIKING_GATEWAY_PORT=tcp://…`) do not override the file.
- A value in the file can also be a `"$VAR"` reference, resolved from the environment.
- The `encryption` block can only be set in the file.
- `client_rules`, `storage`, `default_upstreams` and `default_profile` take whole sections as JSON, for example `OPENVIKING_GATEWAY_CLIENT_RULES='{"auxiliary_patterns":{"add":["You are the Acme title writer"]}}'` or `OPENVIKING_GATEWAY_DEFAULT_PROFILE='{"max_tokens":2400}'`.
- The `OPENVIKING_GATEWAY_UPSTREAM_EGRESS_EXEMPT_HOSTS` variable takes a JSON array, for example `["ark.cn-beijing.volces.com"]`.
- Containers usually need no file: set the fields they need as variables.

## Validation {#validation}

| What | Rule |
| --- | --- |
| `openviking_url` and `public_url` | HTTP(S), with no credentials, query or fragment |
| Upstream `base_url` | Its own rules; see [Endpoint](07-upstreams.md#endpoint) |
| `management_key` | At least 32 characters once `$VAR` references are resolved; an unresolved `$VAR` fails |
| `tenancy` | `key` requires `management_api: false`; it has no effect when `openviking_keys` is off |
| `host_routing` | Requires `trusted_host_headers: true` and `management_api: false` |
| `client_rules` | Every added pattern must be a valid Python regular expression; added tag names start with an ASCII letter and use only ASCII letters, digits, `_`, `.`, `:` and `-` |
| Unknown fields | Fail validation |
| Removed fields | Ignored, with a startup warning: `encryption_key_env`, `session_ttl_days` (replaced by `session_ttl_seconds`), `capture_concurrency`, `capture_delivery_records`, `request_log_max_bytes` (the `file` sink rotates by time), and in `ov.conf` also the v0.5 fields listed in [Migration](../guides/22-gateway-operations.md#migration) |

## Client rules {#client-rules}

The gateway tells [housekeeping requests](10-overview-and-requests.md#request-types) and the messages clients insert on the user's behalf apart from real user messages by fixed text, listed in the packaged [`client-rules.json`](https://github.com/volcengine/OpenViking/blob/main/openviking_gateway/client-rules.json). When a client's title or summary requests show up as **New message** in the request log, or a real message is treated as housekeeping, add or remove entries in `client_rules`:

```json
{
  "gateway": {
    "enabled": true,
    "client_rules": {
      "auxiliary_patterns": {
        "add": ["You are the Acme title writer"],
        "remove": ["Create a short.{0,40}title"]
      },
      "noise_tags": { "add": ["acme-context"] }
    }
  }
}
```

In `gateway.conf`, `client_rules` sits at the root, without the `gateway` wrapper.

| List | Entries | What a match does |
| --- | --- | --- |
| `auxiliary_patterns` | Regular expressions, ignoring case | Each is matched separately against the Messages `system` field, the Responses `instructions`, the latest user message and text a client appended after the last tool result. A match makes the request **Housekeeping**. System and developer messages inside Chat Completions `messages` or Responses `input` are not checked, so for those clients match text in the user message. |
| `noise_patterns` | Regular expressions, case-sensitive | Ignored when the gateway reads the conversation: left out of request classification, the memory search and saved messages and tool results, but still sent to the model unchanged. A user message left empty is not a new user message, so the request continues the turn. |
| `noise_tags` | Tag names | `<tag …>…</tag>` blocks, in any letter case, handled the same way as `noise_patterns`. |
| `plugin_tags` | Tag names | A complete `<tag>…</tag>` block outside code, in the system prompt or a client message, marks an OpenViking memory plugin in the client. For the rest of that conversation the gateway only forwards requests: no memory, no OpenViking tools, nothing saved (see [When both are in use](../guides/15-gateway.md#when-both-are-in-use)). Add only a tag the plugin itself writes. |

- **`add` appends to the packaged list and `remove` takes entries out of it.** Write a removal exactly as it appears in `client-rules.json`. A removal that matches nothing, for example after an upgrade changed the entry, is ignored with a startup warning. The packaged list cannot be replaced as a whole, so entries added in later releases keep working.
- **Match text only the client writes.** Use a full sentence from the client's own prompt rather than a short phrase. A user message that matches makes its whole turn housekeeping, so none of it is searched for or saved; a pattern that also matches the main conversation's system prompt does this to every request. Anchor a noise pattern to the whole message (`"\\A…\\Z"` in JSON) so it never cuts text out of a real message.
- **Changes take effect at startup.** Restart the server or the standalone gateway after editing.

## Context profile settings {#context-profile-settings}

In Studio: **Profiles** → a profile. The tables follow the editor's sections, with the Studio label first and then the name in the management API, which calls context profiles `policies`. **Name** (`name`, default `Default`) is the profile's display name; what each section does is explained in [Context profiles](08-context-profiles.md#context-profiles). **Let clients override settings** (`client_overrides`, default `true`) lets clients change every other setting for a new conversation with the `X-OpenViking-Context` header; see [Let clients override settings](08-context-profiles.md#client-overrides). The two switches below it, which that header cannot set either, are in [Secret sealing](#profile-seal-secrets).

### Secret sealing {#profile-seal-secrets}

Explained in [Secret sealing in the gateway](14-seal-secrets.md).

| Studio label | API name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Seal secrets | `seal_secrets` | `false` | | Send registered credentials, and new tokens the user types, to the model only as references; give client tools the real values. Needs OpenViking Server 0.5.7 or later. A request that cannot be sealed is refused. `X-OpenViking-Context` cannot set it. |
| Also store secrets found in tool output | `enroll_tool_secrets` | `false` | | Also store new tokens from tool results and attached blocks. Only with `seal_secrets`. `X-OpenViking-Context` cannot set it. |

### Recall memory {#profile-recall}

Explained in [Recall memory](08-context-profiles.md#recall-memory).

| Studio label | API name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Recall memory | `recall` | `true` | | Search memory for each new user message. |
| User profile at conversation start | `profile` | `true` | | Provide the user profile when a conversation starts, independently of recall. |
| Soul at conversation start | `soul` | `true` | | Provide the user's `memories/soul.md` when a conversation starts and tell the model to follow it, independently of recall. It is added whole, outside the opening context budget. |
| Opening context budget | `profile_max_tokens` | `4000` | 0–32,000 | Separate budget for the profile and catalogs; 0 leaves them out. Catalogs need the OpenViking `read` tool (`openviking_read`). |
| Show recall summary | `show_recall` | `false` | | Start the reply with a summary of what OpenViking added, or why recall failed. The model never sees it. |
| Sources | `context_types` | `memory`, `resource`, `skill` | At least one while recall is on (checked by Studio only) | What to search: memories, resources, skills. |
| Budget per message | `max_tokens` | `1600` | 64–32,000 | Most tokens added to one message. |
| Budget per context window | `session_max_tokens` | `30000` | 0 or more | Most tokens added within one context window; resets after each compaction. 0 turns recall off. |
| Relevance threshold | `score_threshold` | `0.35` | 0–1 | Lowest relevance score accepted. |
| Time limit | `recall_timeout` | `2` (seconds) | More than 0, up to 30 | How long a search may take before the message goes on without memory. |
| Query length | `query_max_chars` | `8000` | 3–32,000 | Characters of the message used as the search query. |
| Peer scope | `recall_peer_scope` | `all` | `all`, `actor` | `all`: the request's peer comes first, and other peers' memories can still be recalled. `actor`: recall and OpenViking tools reach only the user's own memories and the request's peer's; see [Recall only the current peer](03-connect-clients.md#peer-scope). |
| Limit by category | `quotas` | `{}` (off) | Keys: `events`, `entities`, `preferences`, `experiences`, `resources`, `skills`; when set, at least one above 0 (checked by Studio only) | Most entries per category; only categories above 0 are searched. |

The management API saves `context_types` and the `quotas` keys without checking them. An unknown `quotas` key makes every recall fail, because OpenViking rejects it.

### Save conversations {#profile-saving}

Explained in [Save conversations](08-context-profiles.md#save-conversations). With `openviking_auto_commit: true`, OpenViking commits by these values: the gateway gives them to OpenViking as the session's `auto_commit_policy` when it first saves to the session, and again on its first save after the setting changes.

| Studio label | API name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Save conversations | `capture` | `true` | | Save finished turns to OpenViking. |
| Commit when idle for | `idle_seconds` | `1800` (seconds) | 1 or more; with `openviking_auto_commit`, values below 300 count as 300 | Time after the conversation's last finished turn at which everything left in the session is committed. With `openviking_auto_commit`, needs `memory.session_auto_commit.enabled: true` on the OpenViking server. |
| Commit after | `commit_tokens` | `100000` | 1 or more; with `openviking_auto_commit`, values above 1,000,000 count as 1,000,000 | Uncommitted tokens at the end of a turn at which the session is committed at once. |
| Keep recent messages | `keep_recent_messages` | `10` | 0–1,000 | Latest messages a **Commit after** commit leaves in the session. |
| (API only) | `capture_memory_types` | `null` (inherit the user's policy on Server 0.5.0+) | Memory type names, such as `preferences` or `events`; `[]` extracts none | Memory types OpenViking extracts from saved conversations. An explicit list sets a session policy. |

The management API saves `capture_memory_types` without checking the names. OpenViking rejects a name it does not know, or a type it has disabled, when the gateway creates the conversation's OpenViking session: nothing from the conversation is saved, and every request that ends a turn shows **Failed** with the reason `openviking_http_400`. A corrected profile reaches only conversations that start afterwards. `cases` and `trajectories` are extracted only together with `experiences`: listing `experiences` adds both, and without it they are dropped, so a list of only those two extracts nothing.

### Long conversations {#profile-long-conversations}

Explained in [Long conversations in the gateway](05-long-conversations.md#long-conversations).

| Studio label | API name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Compaction | `compaction` | `true` | | Replace the earlier part of a conversation with a summary near the context window. |
| Compact at | `compaction_threshold` | `0.9` | 0.5–0.98 | Share of the context window that triggers compaction. |
| Summary length | `summary_max_tokens` | `8000` | 1,000–32,000 | Most tokens in one summary. |
| Default context window | `context_window` | Not set (1,000,000 assumed) | 1,024 or more | Window used when the upstream does not list the model; see [Set the model's context window](05-long-conversations.md#context-window). |
| Agent-managed context windows | `agent_windows` | `false` | | Experimental. Let the model start new context windows itself; needs OpenViking tools. |
| Soft reminder at | `window_soft_ratio` | `0.7` | 0.3–0.95, below `window_hard_ratio` | Share of the window at which the model is reminded to start a new window soon. |
| Hard reminder at | `window_hard_ratio` | `0.85` | 0.4–0.97 | Share of the window at which the model is told to start a new window now. |

### OpenViking tools {#profile-tools}

Explained in [Choose tools](04-openviking-tools.md#choose-tools) and [Limits](04-openviking-tools.md#limits).

| Studio label | API name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| OpenViking tools | `gateway_tools` | `true` | | Offer OpenViking tools for Chat Completions, full-history Responses and Anthropic Messages. |
| Tools (unchecked boxes) | `disabled_tools` | `[]` (none) | OpenViking tool names, without `openviking_` | Tools new conversations do not get; every other available tool is offered, including ones added later. |
| — (API only) | `tools_read_only` | `false` | | Offer only the tools OpenViking marks read-only (`readOnlyHint` and not `destructiveHint`). |
| Show tool calls | `show_tool_calls` | `true` | | Add a one-line notice to the reply for each OpenViking tool call. |
| Rounds per request | `tool_max_rounds` | `null` (no limit) | 1 or more | Tool rounds after which further OpenViking calls are refused. |
| Time limit per call | `tool_timeout_seconds` | `30` (seconds) | More than 0, up to 120 | A slower call returns an error to the model. |
| Result size | `tool_result_bytes` | `65536` (bytes) | 1,024–1,048,576 | Longer results are cut off before the model sees them. |
| Total time | `tool_total_seconds` | `null` (no limit) | More than 0 | Seconds after which a request still using tools fails. |
| Token budget | `tool_total_tokens` | `null` (no limit) | 1,024 or more | Estimated tokens tool calls and results may add to one request before further OpenViking calls are refused. |

API requests that omit `disabled_tools` get an empty list, so with `gateway_tools` on every available tool is offered.

## Upstream settings {#upstream-settings}

In Studio: **Upstreams** → an upstream. The tables follow the editor's four sections; what each field does is explained in [Upstreams](07-upstreams.md#upstreams).

### Endpoint {#upstream-endpoint}

| Studio label | API name | Default | Accepted values | Meaning |
| --- | --- | --- | --- | --- |
| Name | `name` | — (required) | | Display name. |
| Provider | `vendor` | `generic` | `generic`, `anthropic`, `openai`, `deepseek`, `ark` (Volcano Engine Ark), `byteplus` (BytePlus ModelArk) | Studio offers only the protocols a provider supports; the API accepts any pair. |
| Protocol | `protocol` | — (required) | `anthropic` (Anthropic Messages), `chat` (Chat Completions), `responses` (Responses) | The API this upstream speaks. |
| Base URL | `base_url` | — (required) | HTTP(S) URL | Provider address; defaults are in [What an upstream is](07-upstreams.md#upstreams) and path rules in [Endpoint](07-upstreams.md#endpoint). |
| Append protocol endpoint path | `append_endpoint_path` | `true` | | Appends the selected protocol's path; when false, uses `base_url` as the complete request URL. |

### Credentials {#upstream-credentials}

| Studio label | API name | Default | Accepted values | Meaning |
| --- | --- | --- | --- | --- |
| Who provides the API key | `auth_mode` | `managed` | `managed` (the gateway holds the API key), `passthrough` (each client sends its own key) | See [Credentials](07-upstreams.md#credentials). |
| Send the key as | `key_header` | `authorization` | `authorization` (Bearer), `api-key`, `x-api-key` | Ignored when `base_url` contains `{api_key}`. |
| API key | `api_key` | empty | | Write-only; see [Credentials](07-upstreams.md#credentials). |
| Extra headers | `headers` | `{}` | Header name → value | Write-only; see [Credentials](07-upstreams.md#credentials). |
| This key is a Coding Plan or subscription key | `coding_plan` | `false` | | Rejects requests to this upstream unless allowed. |
| Allow this plan through the gateway | `allow_coding_plan` | `false` | | Allows use of a key marked as Coding Plan. |

### Models {#upstream-models}

| Studio label | API name | Default | Accepted values | Meaning |
| --- | --- | --- | --- | --- |
| Models | `models` | `[]` | Model names | Model names served; empty accepts any name. |
| — (API only) | `accept_unlisted` | `false` | | Also serve models the list does not name, when no upstream lists the requested model; see [Routing](07-upstreams.md#routing). |
| Model aliases | `aliases` | `{}` | Name clients use → model sent to the upstream | |
| Context windows | `context_windows` | `{}` | Model → tokens, each at least 1,024 | Each model's context window; see [Set the model's context window](05-long-conversations.md#context-window). |

### Prices {#upstream-prices}

These fields are accepted both by the upstream API and in `default_upstreams`. See [Prices](07-upstreams.md#prices) for model lookup, authentication exclusions and the upgrade order.

| Studio label | API name | Default | Accepted values | Meaning |
| --- | --- | --- | --- | --- |
| Prices | `prices` | `{}` | Nonempty model name → price object | All prices are per million tokens; estimates use current prices when logs are read. |
| Currency | `currency` | `""` | Free label, at most 16 characters | For example `USD` or `CNY`; labels are not converted or added together. |

Each price object requires `input` and `output`. Optional `cache_read` and `cache_write` default to `null`, meaning use `input`. All supplied numeric prices must be finite and at least zero; unknown fields are rejected. For example, an upstream can include:

```json
{
  "prices": {
    "example-model": {"input": 2, "output": 8, "cache_read": 0.2}
  },
  "currency": "USD"
}
```

### Routing {#upstream-routing}

| Studio label | API name | Default | Accepted values | Meaning |
| --- | --- | --- | --- | --- |
| List position | `priority` | `0` | Integer | Higher values come first for new conversations; ties use ascending upstream ID order. In Studio, set this by moving rows in the upstream list. |
| Use the next upstream on failure | `failover` | `false` | `true`, `false` | Allows leaving this upstream on eligible failures before the client response starts; applies separately to each hop. See [Failover](07-upstreams.md#failover) for triggers, target restrictions and rolling upgrades. |
| Enabled | `enabled` | `true` | | A turned-off upstream receives no requests. |
| Allow OpenViking tools | `allow_gateway_tools` | `true` | | Whether OpenViking tools can be offered through this upstream. |
| Restore reasoning the client drops | `replay_reasoning` | `null` (follows the provider) | `null`, `true`, `false` | Puts reasoning the client dropped back on earlier replies. `null` means on for `deepseek`, `ark` and `byteplus` and off for other providers; `true` or `false` overrides that. Studio saves `null` while the switch matches the provider default. |
| Minimum cacheable prompt | `cache_min_tokens` | `1024` | 0 or more | Ark and ModelArk only; affects how cache eligibility is reported. |

## Next steps {#next-steps}

- [Standalone deployment](../guides/22-gateway-operations.md#standalone-deployment): create `gateway.conf` and run the gateway on its own.
- [Enable it in the server](../guides/22-gateway-operations.md#enable-it-in-the-server): turn on the embedded gateway in `ov.conf`.
- [Context profiles](08-context-profiles.md) and [Upstreams](07-upstreams.md): what these settings do, in Studio terms.
- [Management API](../api/25-gateway.md): gateway key fields, every management operation, the access rules and the error reasons.
