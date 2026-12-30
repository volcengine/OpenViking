---
description: Look up every OpenViking Context API configuration field, environment variable, storage provider, context profile setting, and upstream setting.
---

# OpenViking Context API Configuration

This reference covers every field in embedded (`ov.conf` `gateway` section) and standalone (`gateway.conf`) OpenViking Context API deployments, environment-variable overrides, context profile fields, and upstream settings. For conceptual workflows and Studio instructions, see [Gateway Overview](../../agents/gateway/overview.md), [Studio Management](../../agents/gateway/studio-management.md), and [Gateway Operations](../../agents/gateway/operations.md).

> **Complete JSON Schema**: [`gateway.conf.schema.json`](/schemas/gateway.conf.schema.json) for standalone deployments (or the `gateway` section in [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) for embedded mode), auto-exported from Pydantic models and verified in CI. Map it via editor `json.schemas` settings rather than adding an inline `"$schema"` key to `gateway.conf`.

## Where the Settings Live {#configuration-reference}

Embedded and standalone gateways share most fields; they differ in which file holds them and how you initialize it (single-form fields are marked *(Embedded only)* / *(Standalone only)* under [Gateway fields](#gateway-fields)):

| | Embedded | Standalone |
| --- | --- | --- |
| File | The `gateway` section of `ov.conf` | The root of `gateway.conf`, with no `gateway` wrapper |
| Created by | `openviking-server init` | `openviking-gateway init` |
| Which file is read | The server's own `ov.conf` | `--config` or `OPENVIKING_GATEWAY_CONFIG_FILE` (must exist); otherwise `~/.openviking/gateway.conf` or `/etc/openviking/gateway.conf` |
| Listen & workers | Inherited from the server | The `host`, `port`, and `workers` fields |

`OPENVIKING_CONFIG_FILE` only selects the server's `ov.conf`; it never points a standalone gateway at a file.

## Gateway Fields {#gateway-fields}

Example standalone `gateway.conf` routing OpenViking keys before any account is configured:

```json
{
  "openviking_url": "http://openviking:1933",
  "management_key": "$GATEWAY_MANAGEMENT_KEY",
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

<table class="ov-grouped-table">
  <thead>
    <tr><th>Group</th><th>Field</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="8">Listen &amp; Public URL</td>
      <td class="ov-key"><code>enabled</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>(Embedded only) Enable the gateway inside <code>openviking-server</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_url</code></td>
      <td class="ov-def">Required</td>
      <td>(Standalone only) HTTP(S) address of OpenViking Server</td>
    </tr>
    <tr>
      <td class="ov-key"><code>host</code> / <code>port</code></td>
      <td class="ov-def"><code>127.0.0.1:1935</code></td>
      <td>(Standalone only) Listen address and port (<code>1</code>–<code>65535</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>workers</code></td>
      <td class="ov-def"><code>1</code></td>
      <td>(Standalone only) Worker processes (<code>1</code>–<code>64</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>keep_alive_seconds</code></td>
      <td class="ov-def"><code>75</code></td>
      <td>(Standalone only) Idle HTTP keep-alive seconds (<code>&gt; 0</code>); set above LB idle timeout</td>
    </tr>
    <tr>
      <td class="ov-key"><code>public_url</code></td>
      <td class="ov-def">empty</td>
      <td>External address without <code>/context</code> (auto-appended); embedded falls back to <code>server.public_base_url</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>mcp_file_links</code></td>
      <td class="ov-def"><code>"proxy"</code></td>
      <td><code>"proxy"</code> rewrites to <code>public_url/context/{uploads,downloads}</code>; <code>"direct"</code> passes server links through</td>
    </tr>
    <tr>
      <td class="ov-key"><code>min_server_version</code></td>
      <td class="ov-def"><code>"0.4.16"</code></td>
      <td>Minimum OpenViking Server version accepted by standalone gateway</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3">Storage &amp; Crypto</td>
      <td class="ov-key"><code>storage_path</code></td>
      <td class="ov-def"><code>~/.openviking/gateway</code></td>
      <td>Local SQLite storage directory</td>
    </tr>
    <tr>
      <td class="ov-key"><code>storage</code></td>
      <td class="ov-def">Both <code>sqlite</code></td>
      <td>Per-port <code>kernel</code> / <code>management</code> backends and shared Redis (see Storage Providers below)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>encryption</code></td>
      <td class="ov-def">Plaintext</td>
      <td>(Standalone only) Same schema as <code>ov.conf</code> <code>encryption</code>; embedded uses server's section</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="6">Auth &amp; Defaults</td>
      <td class="ov-key"><code>management_api</code></td>
      <td class="ov-def"><code>true</code></td>
      <td>Registers management routes; disabling also removes standalone admin proxy &amp; Studio while keeping model routes and <code>/health</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>management_key</code></td>
      <td class="ov-def">empty</td>
      <td>Key required to change upstreams and context profiles (<code>&gt;= 32</code> characters); see <a href="../../agents/gateway/operations#gateway-management-key">management key</a></td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_keys</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>Allow authenticating with an OpenViking user API key using account's default profile &amp; enabled upstreams</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tenancy</code></td>
      <td class="ov-def"><code>"account"</code></td>
      <td><code>"account"</code> or <code>"key"</code>; <code>"key"</code> requires <code>management_api: false</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>default_upstreams</code></td>
      <td class="ov-def"><code>{}</code></td>
      <td>Fallback upstreams for OpenViking keys when account stores none (stable ID → upstream settings)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>default_profile</code></td>
      <td class="ov-def">Built-in</td>
      <td>Fallback profile when account has no <code>default</code> profile (also seeded in embedded <code>dev</code> mode)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">Sessions &amp; Rules</td>
      <td class="ov-key"><code>session_ttl_seconds</code></td>
      <td class="ov-def"><code>86400</code> (1 d)</td>
      <td>Inactivity TTL for conversations, OpenViking key records, and user records (<code>&gt;= 3600</code>, auto-extended in use)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>response_ttl_seconds</code></td>
      <td class="ov-def"><code>2592000</code> (30 d)</td>
      <td>Retention for mapping Responses IDs to upstreams (<code>&gt;= 60</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_auto_commit</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>Delegate committing saved conversations to server auto-commit (idle commit requires <code>memory.session_auto_commit.enabled</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>client_rules</code></td>
      <td class="ov-def"><code>{}</code></td>
      <td>Additions/removals to housekeeping, noise, and plugin detection rules (see Client Rules below)</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="10">Logs &amp; Metrics</td>
      <td class="ov-key"><code>log_path</code></td>
      <td class="ov-def">empty</td>
      <td>(Standalone only) Rotating UTC text app log file (256 MiB × 4 instead of stderr; requires <code>workers: 1</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_sink</code></td>
      <td class="ov-def"><code>"store"</code></td>
      <td><code>"store"</code>, <code>"stdout"</code> (JSONL), or <code>"file"</code> (rotating file; requires single worker)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_path</code></td>
      <td class="ov-def">empty</td>
      <td>Target path required when <code>request_log_sink: "file"</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_rotation_interval_hours</code></td>
      <td class="ov-def"><code>1</code></td>
      <td>Hourly rotation interval for <code>"file"</code> sink (<code>&gt;= 1</code>, named by starting UTC hour)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_backup_count</code></td>
      <td class="ov-def"><code>168</code></td>
      <td>Rotated <code>"file"</code> sink files retained (<code>0</code> keeps all)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_limit</code></td>
      <td class="ov-def"><code>10000</code></td>
      <td>Max records read for overview and retained per account in Redis (SQLite not count-trimmed; ~10 MB / 10k Redis records)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>log_retention_days</code></td>
      <td class="ov-def"><code>30</code></td>
      <td>Days to retain request logs in storage (<code>&gt;= 1</code>; stdout/file retention is external)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>snapshot_interval_seconds</code> / <code>trusted_host_headers</code></td>
      <td class="ov-def"><code>0</code> / <code>false</code></td>
      <td>Counter status line interval (<code>0</code> off); record a trusted fronting service's <code>X-OpenViking-{Resource-Id,Request-Source}</code>, isolate state per resource, and honor <code>X-OpenViking-Probe</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>host_routing</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>Take each request's upstreams and profile fields from a trusted fronting service; see <a href="../../agents/gateway/operations#host-routing">host routing</a></td>
    </tr>
    <tr>
      <td class="ov-key"><code>response_diagnostics</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>Let callers get diagnostics, including upstream IDs, models, and tool arguments and results, in a reply by sending <code>X-OpenViking-Diagnostics: 1</code>; see <a href="../../agents/gateway/connect-clients#response-diagnostics">diagnostics in the reply</a></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="11">Timeouts &amp; Limits</td>
      <td class="ov-key"><code>max_body_bytes</code></td>
      <td class="ov-def"><code>268435456</code></td>
      <td>Request &amp; upload payload cap (256 MiB, <code>&gt;= 1024</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_inflight_requests</code></td>
      <td class="ov-def"><code>0</code> (unlimited)</td>
      <td>Per-process concurrent model request cap; excess returns HTTP <code>503 gateway_overloaded</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>upstream_timeout_seconds</code></td>
      <td class="ov-def"><code>600</code></td>
      <td>Wait limit on provider for first byte and each chunk (<code>&gt; 0</code>); triggers <code>504 upstream_timeout</code> or stream error</td>
    </tr>
    <tr>
      <td class="ov-key"><code>upstream_egress</code></td>
      <td class="ov-def"><code>"any"</code></td>
      <td><code>"public"</code> limits model upstreams to HTTPS and public addresses; see <a href="../../agents/gateway/operations#upstream-egress">upstream addresses</a></td>
    </tr>
    <tr>
      <td class="ov-key"><code>upstream_egress_exempt_hosts</code></td>
      <td class="ov-def"><code>[]</code></td>
      <td>Exact DNS hostnames that may resolve to non-public addresses under <code>"public"</code> (no IPs, wildcards, URLs, or ports)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>prepare_timeout_seconds</code></td>
      <td class="ov-def"><code>0</code> (unlimited)</td>
      <td>Max seconds adding memory before forwarding without memory (flagged <code>prepare_timeout</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>summary_timeout_seconds</code></td>
      <td class="ov-def"><code>0</code></td>
      <td>Total seconds for one compaction summary call (<code>0</code> uses <code>upstream_timeout_seconds</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_budget_seconds</code></td>
      <td class="ov-def"><code>0</code></td>
      <td>Shared per-request deadline for key check, recall, profile, and tool list (<code>0</code> uses per-call timeouts)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_breaker_failures</code></td>
      <td class="ov-def"><code>0</code> (off)</td>
      <td>Consecutive unanswered OpenViking calls per account (or trusted resource ID) to trip circuit breaker</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_breaker_seconds</code></td>
      <td class="ov-def"><code>30</code></td>
      <td>Cooldown seconds skipping OpenViking calls for a tripped account before a trial call (<code>&gt; 0</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>health_interval_seconds</code></td>
      <td class="ov-def"><code>60</code></td>
      <td>Interval between OpenViking health checks (<code>&gt;= 1</code>)</td>
    </tr>
  </tbody>
</table>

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
- `storage.redis` reuses OpenViking's `RedisCacheConfig` fields (`mode`, `endpoints`, `username`, `password_env`, `db`, `pool_size`, `connect_timeout_ms`, `command_timeout_ms`, `tls_insecure_skip_verify`, plus Sentinel fields). `command_timeout_ms` defaults to `5000` (`> 0`); `default_ttl_seconds` does not govern gateway retention.
- Use `mode: "cluster"`, multiple seed endpoints, and `db: 0` for Cluster. Use `rediss://` for TLS and `SSL_CERT_FILE` for a private CA. Give the gateway a dedicated Redis instance with `volatile-lru` eviction and AOF; see [Gateway Operations](../../agents/gateway/operations.md).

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
- File values may also reference `"$VAR"`, expanded from the environment. The `encryption` block can only be configured in the file.
- Object fields (`client_rules`, `storage`, `default_upstreams`, `default_profile`) accept JSON strings (for example `OPENVIKING_GATEWAY_DEFAULT_PROFILE='{"max_tokens":2400}'`), and `upstream_egress_exempt_hosts` a JSON array.

## Validation {#validation}

| Target | Rule |
| --- | --- |
| `openviking_url`, `public_url` | HTTP(S) without credentials, query string, or fragment |
| Upstream `base_url` | Follows upstream endpoint rules in [Studio Management](../../agents/gateway/studio-management.md) |
| `management_key` | At least 32 characters after resolving `$VAR`; unresolved `$VAR` fails validation |
| `tenancy` | `"key"` requires `management_api: false`; ignored when `openviking_keys` is `false` |
| `host_routing` | Requires `trusted_host_headers: true` and `management_api: false` |
| `upstream_egress` | With `"public"`, every `default_upstreams` entry must use HTTPS and name no non-public IP |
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

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>seal_secrets</code></td>
      <td>Seal secrets</td>
      <td class="ov-def"><code>false</code></td>
      <td>Send registered credentials and newly typed tokens to models only as references while passing real values to client tools (needs Server <code>0.5.7+</code>; unsealable requests refused; not overridable via header)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>enroll_tool_secrets</code></td>
      <td>Also store secrets found in tool output</td>
      <td class="ov-def"><code>false</code></td>
      <td>Enroll new tokens discovered in tool outputs and attached blocks (requires <code>seal_secrets</code>; not overridable via header)</td>
    </tr>
  </tbody>
</table>

### Recall Memory {#profile-recall}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description &amp; Range</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>recall</code></td>
      <td>Recall memory</td>
      <td class="ov-def"><code>true</code></td>
      <td>Search memory for each new user message</td>
    </tr>
    <tr>
      <td class="ov-key"><code>profile</code></td>
      <td>User profile at start</td>
      <td class="ov-def"><code>true</code></td>
      <td>Provide user profile at conversation start (independent of <code>recall</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>soul</code></td>
      <td>Soul at start</td>
      <td class="ov-def"><code>true</code></td>
      <td>Provide <code>memories/soul.md</code> in full outside <code>profile_max_tokens</code> (independent of <code>recall</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>profile_max_tokens</code></td>
      <td>Opening context budget</td>
      <td class="ov-def"><code>4000</code></td>
      <td>Separate budget for profile and catalogs (<code>0</code>–<code>32000</code>; <code>0</code> omits; catalogs need <code>openviking_read</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>show_recall</code></td>
      <td>Show recall summary</td>
      <td class="ov-def"><code>false</code></td>
      <td>Prepend a user-visible recall summary (never sent to model)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>context_types</code></td>
      <td>Sources</td>
      <td class="ov-def">All three</td>
      <td><code>["memory", "resource", "skill"]</code> (non-empty when <code>recall</code> is on)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_tokens</code></td>
      <td>Budget per message</td>
      <td class="ov-def"><code>1600</code></td>
      <td>Max tokens added per message (<code>64</code>–<code>32000</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>session_max_tokens</code></td>
      <td>Budget per window</td>
      <td class="ov-def"><code>30000</code></td>
      <td>Max tokens per context window (resets after compaction; <code>0</code> disables recall)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>score_threshold</code></td>
      <td>Relevance threshold</td>
      <td class="ov-def"><code>0.35</code></td>
      <td>Minimum relevance score accepted (<code>0</code>–<code>1</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>recall_timeout</code></td>
      <td>Time limit</td>
      <td class="ov-def"><code>2s</code></td>
      <td>Max seconds waiting for recall before forwarding without memory (<code>(0, 30]</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>query_max_chars</code></td>
      <td>Query length</td>
      <td class="ov-def"><code>8000</code></td>
      <td>Message characters used as search query (<code>3</code>–<code>32000</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>recall_peer_scope</code></td>
      <td>Peer scope</td>
      <td class="ov-def"><code>"all"</code></td>
      <td><code>"all"</code> prioritizes request peer and recalls others; <code>"actor"</code> recalls only user memories and request peer, which is also the default for <code>find</code>/<code>search</code>/<code>remember</code>; the model can still search every peer with <code>peer_scope="all"</code> (to stop user-level writes, see <a href="../../agents/gateway/connect-clients#peer">peers</a>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>quotas</code></td>
      <td>Limit by category</td>
      <td class="ov-def"><code>{}</code> (off)</td>
      <td>Keys: <code>events</code>, <code>entities</code>, <code>preferences</code>, <code>experiences</code>, <code>resources</code>, <code>skills</code> (only <code>&gt; 0</code> searched; unknown keys reject recalls)</td>
    </tr>
  </tbody>
</table>

### Save Conversations {#profile-saving}

When `openviking_auto_commit: true`, the gateway passes these thresholds as the OpenViking session's `auto_commit_policy` on first save (and after setting updates).

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description &amp; Range</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>capture</code></td>
      <td>Save conversations</td>
      <td class="ov-def"><code>true</code></td>
      <td>Save completed turns to OpenViking</td>
    </tr>
    <tr>
      <td class="ov-key"><code>idle_seconds</code></td>
      <td>Commit when idle for</td>
      <td class="ov-def"><code>1800s</code></td>
      <td>Idle seconds before committing (<code>&gt;= 1</code>; clamped <code>300</code>–<code>604800</code> with auto-commit, requires <code>memory.session_auto_commit.enabled</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>commit_tokens</code></td>
      <td>Commit after</td>
      <td class="ov-def"><code>100000</code></td>
      <td>Pending token threshold triggering commit (<code>&gt;= 1</code>; capped at <code>1000000</code> with auto-commit)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>keep_recent_messages</code></td>
      <td>Keep recent messages</td>
      <td class="ov-def"><code>10</code></td>
      <td>Latest messages kept in session on token-threshold commit (<code>0</code>–<code>1000</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>capture_memory_types</code></td>
      <td>(API only)</td>
      <td class="ov-def"><code>null</code></td>
      <td>Inherits user policy on <code>0.5.0+</code>; <code>[]</code> disables extraction (<code>cases</code>/<code>trajectories</code> require <code>experiences</code>; unknown names return <code>400</code>)</td>
    </tr>
  </tbody>
</table>

### Long Conversations {#profile-long-conversations}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description &amp; Range</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>compaction</code></td>
      <td>Compaction</td>
      <td class="ov-def"><code>true</code></td>
      <td>Replace earlier turns with a summary near the context window</td>
    </tr>
    <tr>
      <td class="ov-key"><code>compaction_threshold</code></td>
      <td>Compact at</td>
      <td class="ov-def"><code>0.9</code></td>
      <td>Context window fraction triggering compaction (<code>0.5</code>–<code>0.98</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>summary_max_tokens</code></td>
      <td>Summary length</td>
      <td class="ov-def"><code>8000</code></td>
      <td>Max tokens in one compaction summary (<code>1000</code>–<code>32000</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>context_window</code></td>
      <td>Default context window</td>
      <td class="ov-def"><code>1000000</code></td>
      <td>Fallback window when upstream omits the model (<code>&gt;= 1024</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>agent_windows</code></td>
      <td>Agent-managed windows</td>
      <td class="ov-def"><code>false</code></td>
      <td>Experimental; allow model to start new windows using OpenViking tools</td>
    </tr>
    <tr>
      <td class="ov-key"><code>window_soft_ratio</code></td>
      <td>Soft reminder at</td>
      <td class="ov-def"><code>0.7</code></td>
      <td>Window ratio for soft reminder (<code>0.3</code>–<code>0.95</code>, must be <code>&lt; window_hard_ratio</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>window_hard_ratio</code></td>
      <td>Hard reminder at</td>
      <td class="ov-def"><code>0.85</code></td>
      <td>Window ratio for hard reminder (<code>0.4</code>–<code>0.97</code>)</td>
    </tr>
  </tbody>
</table>

### OpenViking Tools {#profile-tools}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description &amp; Range</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>gateway_tools</code></td>
      <td>OpenViking tools</td>
      <td class="ov-def"><code>true</code></td>
      <td>Offer OpenViking tools on Chat Completions, full-history Responses, and Anthropic Messages</td>
    </tr>
    <tr>
      <td class="ov-key"><code>disabled_tools</code></td>
      <td>Tools (unchecked)</td>
      <td class="ov-def"><code>[]</code></td>
      <td>Tools omitted from new conversations (without <code>openviking_</code> prefix)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tools_read_only</code></td>
      <td>— (API only)</td>
      <td class="ov-def"><code>false</code></td>
      <td>Offer only tools marked read-only (<code>readOnlyHint</code> and not <code>destructiveHint</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>show_tool_calls</code></td>
      <td>Show tool calls</td>
      <td class="ov-def"><code>true</code></td>
      <td>Prepend a one-line notice per OpenViking tool call</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_max_rounds</code></td>
      <td>Rounds per request</td>
      <td class="ov-def"><code>null</code> (unlimited)</td>
      <td>Max OpenViking tool rounds per request (<code>&gt;= 1</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_timeout_seconds</code></td>
      <td>Time limit per call</td>
      <td class="ov-def"><code>30s</code></td>
      <td>Per-call timeout returning an error to the model (<code>(0, 120]</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_result_bytes</code></td>
      <td>Result size</td>
      <td class="ov-def"><code>65536</code></td>
      <td>Max bytes returned per tool result before truncation (<code>1024</code>–<code>1048576</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_total_seconds</code></td>
      <td>Total time</td>
      <td class="ov-def"><code>null</code> (unlimited)</td>
      <td>Max cumulative tool time per request (<code>&gt; 0</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_total_tokens</code></td>
      <td>Token budget</td>
      <td class="ov-def"><code>null</code> (unlimited)</td>
      <td>Estimated token budget for tool calls/results per request (<code>&gt;= 1024</code>)</td>
    </tr>
  </tbody>
</table>

## Upstream Settings {#upstream-settings}

In Studio: **Upstreams** → select an upstream. See [Studio Management](../../agents/gateway/studio-management.md) for usage details.

### Endpoint {#upstream-endpoint}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description &amp; Values</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>name</code></td>
      <td>Name</td>
      <td class="ov-def">Required</td>
      <td>Display name</td>
    </tr>
    <tr>
      <td class="ov-key"><code>vendor</code></td>
      <td>Provider family</td>
      <td class="ov-def"><code>"generic"</code></td>
      <td><code>ark</code>, <code>byteplus</code>, <code>openai</code>, <code>anthropic</code>, <code>deepseek</code>, <code>generic</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>protocol</code></td>
      <td>Protocol</td>
      <td class="ov-def">Required</td>
      <td><code>anthropic</code>, <code>chat</code>, <code>responses</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>base_url</code></td>
      <td>Base URL</td>
      <td class="ov-def">Required</td>
      <td>Provider HTTP(S) endpoint base</td>
    </tr>
    <tr>
      <td class="ov-key"><code>append_endpoint_path</code></td>
      <td>Append protocol path</td>
      <td class="ov-def"><code>true</code></td>
      <td>Append protocol path; <code>false</code> sends requests directly to <code>base_url</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>models_url</code></td>
      <td>Model list URL</td>
      <td class="ov-def"><code>null</code></td>
      <td>Full model-list URL for fetching models and the connection test, sent with the same credentials; when unset, derived from <code>base_url</code>. Studio fills it in for providers that need it and resets it when <code>base_url</code> changes</td>
    </tr>
  </tbody>
</table>

### Credentials {#upstream-credentials}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description &amp; Values</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>auth_mode</code></td>
      <td>API key source</td>
      <td class="ov-def"><code>"managed"</code></td>
      <td><code>"managed"</code> (gateway-managed) or <code>"passthrough"</code> (client-provided)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>key_header</code></td>
      <td>Send the key as</td>
      <td class="ov-def"><code>"authorization"</code></td>
      <td><code>"authorization"</code>, <code>"api-key"</code>, <code>"x-api-key"</code> (ignored when <code>base_url</code> has <code>{api_key}</code>)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>api_key</code></td>
      <td>API key</td>
      <td class="ov-def">empty</td>
      <td>Write-only credential</td>
    </tr>
    <tr>
      <td class="ov-key"><code>headers</code></td>
      <td>Extra headers</td>
      <td class="ov-def"><code>{}</code></td>
      <td>Write-only extra upstream headers (header → value)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>coding_plan</code></td>
      <td>Coding Plan / subscription key</td>
      <td class="ov-def"><code>false</code></td>
      <td>Marks key as subscription/Coding Plan (rejected unless allowed)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>allow_coding_plan</code></td>
      <td>Allow through gateway</td>
      <td class="ov-def"><code>false</code></td>
      <td>Permits routing a Coding Plan key</td>
    </tr>
  </tbody>
</table>

### Models {#upstream-models}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>models</code></td>
      <td>Models</td>
      <td class="ov-def"><code>[]</code></td>
      <td>Served model names (empty accepts any name)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>accept_unlisted</code></td>
      <td>— (API only)</td>
      <td class="ov-def"><code>false</code></td>
      <td>Also serve models not listed, when no upstream lists the requested one</td>
    </tr>
    <tr>
      <td class="ov-key"><code>aliases</code></td>
      <td>Model aliases</td>
      <td class="ov-def"><code>{}</code></td>
      <td>Map of client name → upstream model</td>
    </tr>
    <tr>
      <td class="ov-key"><code>context_windows</code></td>
      <td>Context windows</td>
      <td class="ov-def"><code>{}</code></td>
      <td>Map of model → tokens (<code>&gt;= 1024</code>)</td>
    </tr>
  </tbody>
</table>

### Prices {#upstream-prices}

Accepted by both the upstream API and `default_upstreams`. All values are per million tokens (finite, `>= 0`). Each price object requires `input` and `output`; optional `cache_read` and `cache_write` default to `null` (using `input`). Unknown fields are rejected.

```json
{
  "prices": {
    "example-model": { "input": 2, "output": 8, "cache_read": 0.2 }
  },
  "currency": "USD"
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>prices</code></td>
      <td>Prices</td>
      <td class="ov-def"><code>{}</code></td>
      <td>Non-empty model name → price object, used to estimate costs when reading logs</td>
    </tr>
    <tr>
      <td class="ov-key"><code>currency</code></td>
      <td>Currency</td>
      <td class="ov-def"><code>""</code></td>
      <td>Free label, max 16 chars (e.g. <code>USD</code>, <code>CNY</code>; never converted across currencies)</td>
    </tr>
  </tbody>
</table>

### Routing {#upstream-routing}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API Name</th><th>Studio Label</th><th>Default</th><th>Description</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>priority</code></td>
      <td>List position</td>
      <td class="ov-def"><code>0</code></td>
      <td>Higher priority wins for new conversations (ties break by ascending upstream ID)</td>
    </tr>
    <tr>
      <td class="ov-key"><code>failover</code></td>
      <td>Use next upstream on failure</td>
      <td class="ov-def"><code>false</code></td>
      <td>Allow failing over before the client response starts</td>
    </tr>
    <tr>
      <td class="ov-key"><code>enabled</code></td>
      <td>Enabled</td>
      <td class="ov-def"><code>true</code></td>
      <td>Disabled upstreams receive no traffic</td>
    </tr>
    <tr>
      <td class="ov-key"><code>allow_gateway_tools</code></td>
      <td>Allow OpenViking tools</td>
      <td class="ov-def"><code>true</code></td>
      <td>Allow OpenViking tools through this upstream</td>
    </tr>
    <tr>
      <td class="ov-key"><code>replay_reasoning</code></td>
      <td>Restore reasoning</td>
      <td class="ov-def"><code>null</code></td>
      <td><code>null</code> enables on <code>ark</code>, <code>byteplus</code>, <code>deepseek</code> and disables elsewhere</td>
    </tr>
    <tr>
      <td class="ov-key"><code>cache_min_tokens</code></td>
      <td>Minimum cacheable prompt</td>
      <td class="ov-def"><code>1024</code></td>
      <td>Ark and BytePlus ModelArk cache eligibility threshold (<code>&gt;= 0</code>)</td>
    </tr>
  </tbody>
</table>

## Next Steps {#next-steps}

- [Gateway Operations](../../agents/gateway/operations.md): standalone deployment, embedded enablement, Redis memory policy, and monitoring.
- [Studio Management](../../agents/gateway/studio-management.md): configuring upstreams, context profiles, and gateway keys in Studio.
- [Connect Clients](../../agents/gateway/connect-clients.md): client setup, OpenViking tools, and long conversations.
- [Gateway API](../api/gateway.md): management API endpoints, access rules, and error codes.
