---
description: Look up every OpenViking Gateway configuration field, environment variable, storage provider, context profile setting, and upstream setting.
---

# OpenViking Gateway Configuration

This reference covers every field in embedded (`ov.conf` `gateway` section) and standalone (`gateway.conf`) OpenViking Gateway deployments, environment-variable overrides, context profile fields, and upstream settings. For conceptual workflows and Studio instructions, see [Gateway Overview](../../agents/gateway/overview.md), [Studio Management](../../agents/gateway/studio-management.md), and [Gateway Operations](../../agents/gateway/operations.md).

> **Complete JSON Schema**: [`gateway.conf.schema.json`](/schemas/gateway.conf.schema.json) for standalone deployments (or the `gateway` section in [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) for embedded mode), auto-exported from Pydantic models and verified in CI. Map it via editor `json.schemas` settings rather than adding an inline `"$schema"` key to `gateway.conf`.

## Where the Settings Live {#configuration-reference}

Embedded and standalone gateways share most fields; they differ in which file holds them and how you initialize it. The **Form** column under [Gateway fields](#gateway-fields) marks fields used by only one deployment form.

| | Embedded | Standalone |
| --- | --- | --- |
| File | The `gateway` section of `ov.conf` | The root of `gateway.conf`, with no `gateway` wrapper |
| Created by | `openviking-server init` | `openviking-gateway init` |
| Which file is read | The server's own `ov.conf` | `--config` or `OPENVIKING_GATEWAY_CONFIG_FILE` (must point to an existing file); otherwise the first of `~/.openviking/gateway.conf` and `/etc/openviking/gateway.conf` that exists |
| Host, port, and workers | Inherited from the server | The `host`, `port`, and `workers` fields |

`OPENVIKING_CONFIG_FILE` only selects the server's `ov.conf`; it never points a standalone gateway at a file.

## Gateway Fields {#gateway-fields}

| Field | Form | Default | Accepted Values | Meaning |
| --- | --- | --- | --- | --- |
| `enabled` | Embedded | `false` | `true`, `false` | Enable the gateway inside `openviking-server` |
| `openviking_url` | Standalone | — (required) | HTTP(S) URL | Address of the OpenViking Server |
| `host` | Standalone | `127.0.0.1` | IP / hostname | Listen address |
| `port` | Standalone | `1935` | `1`–`65535` | Listen port |
| `workers` | Standalone | `1` | `1`–`64` | Worker processes |
| `log_path` | Standalone | empty | File path | Write the application log in UTC text format to this rotating file (256 MiB, four backups) instead of stderr; requires `workers: 1`. See [Gateway Operations](../../agents/gateway/operations.md) |
| `keep_alive_seconds` | Standalone | `75` | `> 0` | Seconds to keep an idle HTTP connection open; set above the load balancer's backend idle timeout |
| `public_url` | Both | empty | HTTP(S) URL without `/gateway` | External address clients use (gateway appends `/gateway`). When empty, an embedded gateway uses `server.public_base_url`; with neither, setup guides use request origin and MCP file links require `mcp_file_links: "direct"` |
| `mcp_file_links` | Both | `"proxy"` | `"proxy"`, `"direct"` | How MCP upload/download links reach clients. `"proxy"` rewrites links to `public_url` + `/gateway/uploads` or `/gateway/downloads` (needs `public_url`). `"direct"` passes OpenViking's links through (needs reachable `OPENVIKING_PUBLIC_BASE_URL` or `server.public_base_url`) |
| `storage_path` | Both | `~/.openviking/gateway` | Directory path | Local SQLite storage directory |
| `storage` | Both | Both ports `sqlite` | See [Storage providers](#storage) | Per-port storage providers and shared Redis connection |
| `encryption` | Standalone | unset (plain text) | Same schema as `ov.conf` `encryption` | Encrypts stored data; see [Server Configuration](./server.md) and [Gateway Operations](../../agents/gateway/operations.md). Embedded gateways use the server's section |
| `management_api` | Both | `true` | `true`, `false` | Registers gateway administration routes; disabling also removes the standalone OpenViking admin proxy and Studio while keeping model routes and `/health` |
| `management_key` | Both | empty | `>= 32` characters | Optional gateway management key; see [Gateway Operations](../../agents/gateway/operations.md) |
| `openviking_keys` | Both | `false` | `true`, `false` | Allow clients to authenticate with an OpenViking user API key using the account's default context profile and all enabled upstreams |
| `tenancy` | Both | `"account"` | `"account"`, `"key"` | Partitions OpenViking-key requests by account or by key; `"key"` requires `management_api: false` |
| `default_upstreams` | Both | `{}` | Map of stable ID → [upstream settings](#upstream-settings) | Upstreams used for OpenViking keys when the account stores none |
| `default_profile` | Both | Built-in defaults | [Context profile settings](#context-profile-settings) | Fallback profile when the account has no `default` profile; also seeded in embedded `dev` mode |
| `min_server_version` | Both | `"0.4.16"` | Version string | Minimum OpenViking Server version accepted by a standalone gateway |
| `session_ttl_seconds` | Both | `86400` (1 day) | `>= 3600` | Inactivity TTL before a conversation expires; also the TTL of OpenViking key records and user records (extended while in use) |
| `response_ttl_seconds` | Both | `2592000` (30 days) | `>= 60` | Retention for mapping Responses IDs to upstreams |
| `request_log_sink` | Both | `"store"` | `"store"`, `"stdout"`, `"file"` | Write request logs to storage, flushed JSON lines on stdout, or rotating file at `request_log_path` (`"file"` requires a single worker process) |
| `request_log_path` | Both | empty | File path | Target file for `request_log_sink: "file"` (required when `"file"`) |
| `request_log_rotation_interval_hours` | Both | `1` | `>= 1` | Hourly rotation interval for `"file"` sink (named by starting UTC hour, e.g. `requests.jsonl.2026-01-31_13`) |
| `request_log_backup_count` | Both | `168` | `>= 0` | Rotated `"file"` sink files retained (`0` keeps all) |
| `request_log_limit` | Both | `10000` | `>= 1` | Max records read for overview and max retained Redis request logs per account (SQLite is not count-trimmed; ~10 MB per 10,000 Redis records baseline estimate) |
| `snapshot_interval_seconds` | Both | `0` | `>= 0` | Seconds between process counter status lines (`0` disables) |
| `trusted_host_headers` | Both | `false` | `true`, `false` | Record `X-OpenViking-Resource-Id` and `X-OpenViking-Request-Source` from an upstream host proxy; enable only when clients cannot reach the gateway directly |
| `log_retention_days` | Both | `30` | `>= 1` | Days to retain request logs in storage (stdout/file retention is managed externally) |
| `max_body_bytes` | Both | `268435456` (256 MiB) | `>= 1024` | Request and upload payload byte limit |
| `upstream_timeout_seconds` | Both | `600` | `> 0` | Wait limit on provider for response start and each subsequent chunk; triggers HTTP `504 upstream_timeout` or stream error event on timeout |
| `prepare_timeout_seconds` | Both | `0` | `>= 0` | Max seconds spent adding memory before forwarding without memory (flagged `prepare_timeout`; excludes compaction summaries; `0` = no limit) |
| `summary_timeout_seconds` | Both | `0` | `>= 0` | Total seconds for one compaction summary call (`0` uses `upstream_timeout_seconds`) |
| `openviking_budget_seconds` | Both | `0` | `>= 0` | Shared per-request deadline for key check, recall, profile, and tool list (`0` uses per-call timeouts) |
| `openviking_breaker_failures` | Both | `0` | `>= 0` | Consecutive unanswered OpenViking calls per account before tripping circuit breaker (`0` disables) |
| `openviking_breaker_seconds` | Both | `30` | `> 0` | Duration OpenViking calls are skipped for a tripped account before a trial call |
| `health_interval_seconds` | Both | `60` | `>= 1` | Interval between OpenViking health checks |
| `openviking_auto_commit` | Both | `false` | `true`, `false` | Delegate committing saved conversations to OpenViking's session auto-commit (idle commit requires `memory.session_auto_commit.enabled: true` on the server). With it on, the records of OpenViking keys used directly store no key. See [Save conversations](../../agents/gateway/studio-management.md#save-conversations) |
| `max_inflight_requests` | Both | `0` | `>= 0` | Concurrent model request cap per process; excess requests get HTTP `503 gateway_overloaded` (`0` = unlimited) |
| `client_rules` | Both | `{}` (packaged rules only) | See [Client rules](#client-rules) | Additions/removals to housekeeping, noise, and plugin detection rules |

Example standalone `gateway.conf` routing OpenViking keys before any account is configured:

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
  "default_profile": { "max_tokens": 2400 }
}
```

## Storage Providers {#storage}

Default storage is local SQLite with no external dependencies. `storage.kernel` and `storage.management` each select `"sqlite"` or `"redis"`; Redis ports share one client configured in `storage.redis` (install `pip install "openviking[expiry]"` outside the official container image). Standalone Redis and Redis Cluster are covered by gateway CI; Sentinel is accepted but not covered by gateway CI.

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

- `OPENVIKING_GATEWAY_STORAGE` accepts the same `storage` object as JSON.
- `key_prefix` defaults to `"ovgw:"`, cannot contain `{`, `}`, `*`, `?`, `[`, `]`, or `\`, and prefixes every key with `<key_prefix>v1:`. Give separate deployments distinct prefixes.
- `storage.redis` reuses OpenViking's `RedisCacheConfig` fields (`mode`, `endpoints`, `username`, `password_env`, legacy `password`, `db`, `pool_size`, `connect_timeout_ms`, `command_timeout_ms`, `default_ttl_seconds`, `tls_insecure_skip_verify`, plus Sentinel `master_name`, `sentinel_username`, `sentinel_password_env`, `sentinel_password`). `command_timeout_ms` defaults to `5000` (`> 0`); `default_ttl_seconds` does not govern gateway retention.
- Use `mode: "cluster"`, multiple seed endpoints, and `db: 0` for Cluster. Use `rediss://` for TLS and `SSL_CERT_FILE` for a private CA.
- Give the gateway a dedicated Redis instance with `volatile-lru` eviction and AOF; see [Gateway Operations](../../agents/gateway/operations.md).

Create a minimal Redis ACL user (run on **every Cluster node**, as ACLs do not replicate):

```bash
redis-cli ACL SETUSER gateway reset on '>replace-with-secret' '~ovgw:*' \
  +@read +@write +@scripting +@connection +@transaction +ping +time +scan +unlink
```

For Redis Cluster, also grant `'+cluster|slots' '+cluster|shards'`. `+time` is required by Lua scripts. Application commands do not auto-retry after connection errors because a failed write may have reached Redis.

## Environment Variables {#environment-variables}

Every gateway field can be overridden via `OPENVIKING_GATEWAY_<UPPERCASE_FIELD>` in both embedded and standalone forms:

```bash
OPENVIKING_GATEWAY_OPENVIKING_URL=http://openviking:1933
OPENVIKING_GATEWAY_PUBLIC_URL=https://ov.example.com
OPENVIKING_GATEWAY_MANAGEMENT_KEY='<management-key>'
```

- **Environment variables override file values.** Non-empty values win; empty values count as unset.
- Values starting with `tcp://` or `udp://` are ignored so Kubernetes service-discovery variables (such as `OPENVIKING_GATEWAY_PORT=tcp://...`) never override config.
- File values may also reference `"$VAR"`, expanded from the environment.
- The `encryption` block can only be configured in the file.
- Object fields (`client_rules`, `storage`, `default_upstreams`, `default_profile`) accept JSON strings (for example `OPENVIKING_GATEWAY_DEFAULT_PROFILE='{"max_tokens":2400}'`).

## Validation {#validation}

| Target | Rule |
| --- | --- |
| `openviking_url`, `public_url` | HTTP(S) without credentials, query string, or fragment |
| Upstream `base_url` | Follows upstream endpoint rules in [Studio Management](../../agents/gateway/studio-management.md) |
| `management_key` | At least 32 characters after resolving `$VAR`; unresolved `$VAR` fails validation |
| `tenancy` | `"key"` requires `management_api: false`; ignored when `openviking_keys` is `false` |
| `client_rules` | Added patterns must be valid Python regexes; added tags start with an ASCII letter and contain only ASCII letters, digits, `_`, `.`, `:`, and `-` |
| Unknown fields | Fail validation |
| Removed fields | Ignored with startup warning: `encryption_key_env`, `session_ttl_days`, `capture_concurrency`, `capture_delivery_records`, `request_log_max_bytes`, and removed v0.5 fields in `ov.conf` |

## Client Rules {#client-rules}

The gateway distinguishes housekeeping requests and client-inserted wrapper text from real user messages using packaged [`client-rules.json`](https://github.com/volcengine/OpenViking/blob/main/openviking_gateway/client-rules.json). Extend or remove packaged entries with `client_rules` (at root in `gateway.conf`, or under `gateway` in `ov.conf`):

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

| List | Entries | Effect on Match |
| --- | --- | --- |
| `auxiliary_patterns` | Case-insensitive regexes | Matched against Messages `system`, Responses `instructions`, latest user message, and text appended after the last tool result; marks the request as **Housekeeping** (Chat Completions `messages` / Responses `input` system messages are not checked) |
| `noise_patterns` | Case-sensitive regexes | Ignored during classification, recall, and saving while still sent unchanged to the model; a user message emptied by noise stripping continues the current turn |
| `noise_tags` | Tag names | Case-insensitive `<tag ...>...</tag>` blocks handled like `noise_patterns` |
| `plugin_tags` | Tag names | Complete `<tag>...</tag>` block outside code marks a client-side OpenViking memory plugin; the gateway switches to pass-through forwarding for that conversation |

`add` appends to the packaged list and `remove` removes exact matches (unmatched removals warn and are ignored). Anchor noise patterns to the whole message (`"\\A...\\Z"` in JSON) to avoid trimming real text. Changes take effect on restart.

## Context Profile Settings {#context-profile-settings}

In Studio: **Profiles** → select a profile. Management API calls profiles `policies`. **Name** (`name`, default `"Default"`) is the display label; **Let clients override settings** (`client_overrides`, default `true`) allows per-conversation overrides via the `X-OpenViking-Context` header, except for [Secret sealing](#profile-seal-secrets).

### Secret Sealing {#profile-seal-secrets}

See [Gateway Overview](../../agents/gateway/overview.md).

| Studio Label | API Name | Default | Meaning |
| --- | --- | --- | --- |
| Seal secrets | `seal_secrets` | `false` | Send registered credentials and newly typed tokens to models only as references while passing real values to client tools (needs OpenViking Server `0.5.7+`; unsealable requests are refused; cannot be overridden via `X-OpenViking-Context`) |
| Also store secrets found in tool output | `enroll_tool_secrets` | `false` | Enroll new tokens discovered in tool outputs and attached blocks (requires `seal_secrets`; cannot be overridden via `X-OpenViking-Context`) |

### Recall Memory {#profile-recall}

| Studio Label | API Name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Recall memory | `recall` | `true` | boolean | Search memory for each new user message |
| User profile at conversation start | `profile` | `true` | boolean | Provide user profile at conversation start (independent of `recall`) |
| Soul at conversation start | `soul` | `true` | boolean | Provide `memories/soul.md` in full at conversation start outside `profile_max_tokens` (independent of `recall`) |
| Opening context budget | `profile_max_tokens` | `4000` | `0`–`32000` | Separate budget for profile and catalogs (`0` omits; catalogs require `openviking_read`) |
| Show recall summary | `show_recall` | `false` | boolean | Prepend a user-visible recall summary (never sent to model) |
| Sources | `context_types` | `["memory", "resource", "skill"]` | non-empty when `recall` is on (Studio check) | Context types searched |
| Budget per message | `max_tokens` | `1600` | `64`–`32000` | Max tokens added per message |
| Budget per context window | `session_max_tokens` | `30000` | `>= 0` | Max tokens added per context window (resets after compaction; `0` disables recall) |
| Relevance threshold | `score_threshold` | `0.35` | `0`–`1` | Minimum relevance score accepted |
| Time limit | `recall_timeout` | `2` (s) | `(0, 30]` | Max seconds to wait for recall before forwarding without memory |
| Query length | `query_max_chars` | `8000` | `3`–`32000` | Message characters used as the search query |
| Peer scope | `recall_peer_scope` | `"all"` | `"all"`, `"actor"` | `"all"` prioritizes request peer and still recalls other peers; `"actor"` restricts recall and tools to user-level memories and the request peer |
| Limit by category | `quotas` | `{}` (off) | Keys: `events`, `entities`, `preferences`, `experiences`, `resources`, `skills` | Per-category max hits (only categories `> 0` are searched; unknown keys cause OpenViking to reject every recall) |

### Save Conversations {#profile-saving}

When `openviking_auto_commit: true`, the gateway passes these thresholds as the OpenViking session's `auto_commit_policy` on first save (and after setting updates).

| Studio Label | API Name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Save conversations | `capture` | `true` | boolean | Save completed turns to OpenViking |
| Commit when idle for | `idle_seconds` | `1800` (s) | `>= 1` (`300`–`604800` clamped with `openviking_auto_commit`) | Idle duration before committing remaining session messages (requires `memory.session_auto_commit.enabled: true` when `openviking_auto_commit: true`) |
| Commit after | `commit_tokens` | `100000` | `>= 1` (capped at `1000000` with `openviking_auto_commit`) | Pending token threshold triggering immediate commit |
| Keep recent messages | `keep_recent_messages` | `10` | `0`–`1000` | Latest messages kept in session on token-threshold commit |
| (API only) | `capture_memory_types` | `null` (inherit user policy on `0.5.0+`) | Memory type names, or `[]` for none | Memory types extracted from saved conversations (`cases` and `trajectories` require listing `experiences`; unknown/disabled names cause `openviking_http_400` on new conversations) |

### Long Conversations {#profile-long-conversations}

| Studio Label | API Name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| Compaction | `compaction` | `true` | boolean | Replace earlier conversation turns with a summary near the context window |
| Compact at | `compaction_threshold` | `0.9` | `0.5`–`0.98` | Fraction of context window triggering compaction |
| Summary length | `summary_max_tokens` | `8000` | `1000`–`32000` | Max tokens in one compaction summary |
| Default context window | `context_window` | unset (`1000000` assumed) | `>= 1024` | Fallback context window when upstream omits the model |
| Agent-managed context windows | `agent_windows` | `false` | boolean | Experimental; allow model to start new windows using OpenViking tools |
| Soft reminder at | `window_soft_ratio` | `0.7` | `0.3`–`0.95` (`< window_hard_ratio`) | Window ratio for soft reminder |
| Hard reminder at | `window_hard_ratio` | `0.85` | `0.4`–`0.97` | Window ratio for hard reminder |

### OpenViking Tools {#profile-tools}

| Studio Label | API Name | Default | Range | Meaning |
| --- | --- | --- | --- | --- |
| OpenViking tools | `gateway_tools` | `true` | boolean | Offer OpenViking tools on Chat Completions, full-history Responses, and Anthropic Messages |
| Tools (unchecked) | `disabled_tools` | `[]` | Tool names without `openviking_` prefix | Tools omitted from new conversations |
| Show tool calls | `show_tool_calls` | `true` | boolean | Prepend a one-line notice per OpenViking tool call |
| Rounds per request | `tool_max_rounds` | `null` (unlimited) | `>= 1` | Max OpenViking tool rounds per request |
| Time limit per call | `tool_timeout_seconds` | `30` (s) | `(0, 120]` | Per-call timeout returning an error to the model |
| Result size | `tool_result_bytes` | `65536` | `1024`–`1048576` | Max bytes returned per tool result before truncation |
| Total time | `tool_total_seconds` | `null` (unlimited) | `> 0` | Max cumulative tool time per request |
| Token budget | `tool_total_tokens` | `null` (unlimited) | `>= 1024` | Estimated token budget for tool calls/results per request |

## Upstream Settings {#upstream-settings}

In Studio: **Upstreams** → select an upstream. See [Studio Management](../../agents/gateway/studio-management.md) for usage details.

### Endpoint {#upstream-endpoint}

| Studio Label | API Name | Default | Accepted Values | Meaning |
| --- | --- | --- | --- | --- |
| Name | `name` | — (required) | string | Display name |
| Provider | `vendor` | `"generic"` | `ark`, `byteplus`, `openai`, `anthropic`, `deepseek`, `generic` | Provider type |
| Protocol | `protocol` | — (required) | `anthropic`, `chat`, `responses` | Upstream API protocol |
| Base URL | `base_url` | — (required) | HTTP(S) URL | Provider endpoint base |
| Append protocol endpoint path | `append_endpoint_path` | `true` | boolean | Append protocol path; `false` sends requests directly to `base_url` |

### Credentials {#upstream-credentials}

| Studio Label | API Name | Default | Accepted Values | Meaning |
| --- | --- | --- | --- | --- |
| Who provides the API key | `auth_mode` | `"managed"` | `"managed"`, `"passthrough"` | Gateway-managed key vs client-provided key |
| Send the key as | `key_header` | `"authorization"` | `"authorization"`, `"api-key"`, `"x-api-key"` | Ignored when `base_url` contains `{api_key}` |
| API key | `api_key` | empty | string | Write-only credential |
| Extra headers | `headers` | `{}` | Map of header → value | Write-only extra upstream headers |
| Coding Plan / subscription key | `coding_plan` | `false` | boolean | Marks key as subscription/Coding Plan (rejected unless allowed) |
| Allow this plan through gateway | `allow_coding_plan` | `false` | boolean | Permits routing a Coding Plan key |

### Models {#upstream-models}

| Studio Label | API Name | Default | Accepted Values | Meaning |
| --- | --- | --- | --- | --- |
| Models | `models` | `[]` | string[] | Served model names (empty accepts any name) |
| Model aliases | `aliases` | `{}` | Map of client name → upstream model | Model name mapping |
| Context windows | `context_windows` | `{}` | Map of model → tokens (`>= 1024`) | Per-model context window sizes |

### Prices {#upstream-prices}

Accepted by both the upstream API and `default_upstreams`. All values are per million tokens (finite, `>= 0`). Each price object requires `input` and `output`; optional `cache_read` and `cache_write` default to `null` (using `input`). Unknown fields are rejected.

| Studio Label | API Name | Default | Accepted Values | Meaning |
| --- | --- | --- | --- | --- |
| Prices | `prices` | `{}` | Non-empty model name → price object | Token cost rates evaluated when reading logs |
| Currency | `currency` | `""` | Free label, max 16 chars | Currency label (e.g. `USD`, `CNY`; never converted across currencies) |

```json
{
  "prices": {
    "example-model": { "input": 2, "output": 8, "cache_read": 0.2 }
  },
  "currency": "USD"
}
```

### Routing {#upstream-routing}

| Studio Label | API Name | Default | Accepted Values | Meaning |
| --- | --- | --- | --- | --- |
| List position | `priority` | `0` | integer | Higher priority wins for new conversations (ties break by ascending upstream ID) |
| Use the next upstream on failure | `failover` | `false` | boolean | Allow failing over before the client response starts |
| Enabled | `enabled` | `true` | boolean | Disabled upstreams receive no traffic |
| Allow OpenViking tools | `allow_gateway_tools` | `true` | boolean | Allow OpenViking tools through this upstream |
| Restore reasoning dropped by client | `replay_reasoning` | `null` (provider default) | `null`, `true`, `false` | `null` enables on `ark`, `byteplus`, `deepseek` and disables elsewhere |
| Minimum cacheable prompt | `cache_min_tokens` | `1024` | `>= 0` | Ark and BytePlus ModelArk cache eligibility threshold |

## Next Steps {#next-steps}

- [Gateway Operations](../../agents/gateway/operations.md): standalone deployment, embedded enablement, Redis memory policy, and monitoring.
- [Studio Management](../../agents/gateway/studio-management.md): configuring upstreams, context profiles, and gateway keys in Studio.
- [Connect Clients](../../agents/gateway/connect-clients.md): client setup, OpenViking tools, and long conversations.
- [Gateway API](../api/gateway.md): management API endpoints, access rules, and error codes.
