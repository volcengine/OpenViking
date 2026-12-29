---
description: HTTP API reference for managing gateway upstreams, context profiles, keys, usage overview, and request logs.
---

# OpenViking Context API Management

HTTP contract for configuring gateway upstreams, context profiles (`policies`), gateway keys, permissions, usage overview, and request logs. Endpoints live under `/context/admin/` on the embedded OpenViking Server port (`1933`) or standalone gateway port (`1935`), and return direct JSON payloads (not the `{status, result}` envelope). Model clients instead call `/context/v1/*`, `/context/api/v3/*`, or `/context/api/compatible/v1/*` (see [Connect Clients](../../agents/gateway/connect-clients.md)).

## Endpoint Overview

| Domain | Path Prefix | Endpoints |
|---|---|---|
| [Access, Overview & Discovery](#access-overview-discovery) | `/context/admin/access`, `/overview`, `/logs`, `/guides`, `/tools` | [`GET` Caller Access](#get-caller-access) · [`GET` Usage Overview](#get-usage-overview) · [`GET` Request Logs](#list-request-logs) · [`GET` Client Guides](#get-client-guides) · [`GET` Available Tools](#list-available-tools) |
| [Upstreams](#upstreams) | `/context/admin/upstreams` | [`GET` List](#list-upstreams) · [`GET` Get](#get-upstream) · [`PUT` Put](#put-upstream) · [`DELETE` Delete](#delete-upstream) · [`POST` Test](#test-upstream) · [`POST` Fetch Models](#fetch-upstream-models) · [`POST` Import Server VLM](#import-server-vlm-settings) |
| [Context Profiles](#context-profiles) | `/context/admin/policies` | [`GET` List](#list-context-profiles) · [`GET` Get](#get-context-profile) · [`PUT` Put](#put-context-profile) · [`DELETE` Delete](#delete-context-profile) |
| [Gateway Keys & Capture](#gateway-keys-capture) | `/context/admin/keys` | [`GET` List](#list-gateway-keys) · [`GET` Get](#get-gateway-key) · [`POST` Issue](#issue-gateway-key) · [`DELETE` Revoke](#revoke-gateway-key) · [`POST` Reset Capture](#reset-conversation-capture) |
| [Host Upstream Checks](#host-upstream-checks) | `/context/host/upstreams` | `POST` Test · `POST` Fetch Models (only with `host_routing`) |
| [Data Deletion](#data-deletion) | `/context/admin/users/{user_id}/data`, `/context/admin/account/data` | [`DELETE` User Data](#delete-user-gateway-data) · [`DELETE` Account Data](#delete-account-gateway-data) |

## Authentication & Scope

Send an OpenViking API key in `X-API-Key` or `Authorization: Bearer` (other `Authorization` schemes carry no key, and sending two different keys returns `401 credential_conflict`; identity cached ≤ 30s; local dev runs as root `default/default`; `trusted` mode is unsupported). Every endpoint accepts optional `?account_id=<id>` for root to target another account; admins and users are restricted to their own account.

Changing upstreams and context profiles, testing upstreams, fetching their models, and importing VLM settings require `X-OpenViking-Gateway-Management-Key`, even for admin/root: a missing key returns `403 management_key_required`, a wrong one `401 management_key_invalid`. If the deployment has no [management key](../../agents/gateway/operations.md#gateway-management-key), these calls return `403 management_key_not_configured`; only a local dev-mode OpenViking server allows them without one. The management key alone works for `/access` and upstream/policy reads and writes (`account_id` defaults to `default`), while issuing keys and reading overview/logs always require an OpenViking identity.

| Operation | Who Can Call |
|---|---|
| Read upstreams & context profiles | Account users, or management key alone (any account) |
| Write/delete upstreams & profiles; test/fetch models | Management key |
| Import server VLM settings | Management key (embedded only) |
| Issue/read/revoke keys; reset capture | User: self · Admin: account · Root: target account |
| Read overview & request logs | User: self · Admin/Root: account |
| Delete user / account gateway data | User data: Admin or Root · Account data: Root |

## Access, Overview & Discovery

### Get Caller Access

`GET /context/admin/access` · Auth: `OpenViking API Key or Management Key`

Returns the caller's resolved role, account scope, capability flags, and deployment warnings. Management UIs and automation scripts should gate actions using these flags.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or standalone management key only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/access" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "managed": true,
  "can_write_objects": false,
  "can_import_vlm": false,
  "can_issue_for_others": true,
  "role": "admin",
  "account_id": "team",
  "user_id": "alice",
  "warnings": []
}
```

**Response fields**: `managed` (whether a management key is configured), capability booleans (`can_write_objects`, `can_import_vlm`, `can_issue_for_others`), resolved `role` / `account_id` / `user_id`, and `warnings` (`["management_key_not_configured"]` when no management key is configured and the caller cannot write, otherwise empty). Invalid OpenViking keys return `401 openviking_http_401`.
**SDK**: HTTP only.

### Get Usage Overview

`GET /context/admin/overview` · Auth: `OpenViking API Key`

Aggregates up to `request_log_limit` (default `10,000`) visible request logs into usage totals, prompt-cache hit rates and alerts, recall stats, capture issues, OpenViking health, and on-read cost estimates.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `today_start` | Query | number | No | `null` | Viewer's local midnight in Unix epoch seconds; selects `cost.scope="today"` when at/after the oldest loaded record |
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/overview?today_start=1796000400" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "requests": 12,
  "last_request_at": 1796003600.5,
  "output_tokens": 4200,
  "cache": {
    "first_call": {
      "requests": 8,
      "input_tokens": 24000,
      "cached_tokens": 12000,
      "cache_hit_ratio": 0.5
    },
    "continuation": {
      "requests": 4,
      "input_tokens": 16000,
      "cached_tokens": 14000,
      "cache_hit_ratio": 0.875
    }
  },
  "degradations": {},
  "recall_count": 18,
  "recall_requests": 8,
  "recall_ms": 42.5,
  "capture_issues": {
    "failed": 0
  },
  "cache_alerts": null,
  "sample_limit": 10000,
  "openviking": {
    "status": "ok"
  },
  "log_retention_days": 7,
  "cost": {
    "scope": "recent",
    "since": 1796000400,
    "request_count": 12,
    "totals": [
      {
        "currency": "USD",
        "amount": 0.24
      }
    ],
    "models": [
      {
        "model": "gpt-4o-mini",
        "currency": "USD",
        "amount": 0.24
      }
    ],
    "usage_reported": 8,
    "usage_eligible": 10
  }
}
```

**Response fields**: `cost` is `null` when no upstream defines `prices` or no records are loaded; currency totals remain separate without conversion. `cost.scope` is `"today"` or `"recent"`, `usage_eligible` counts 2xx API-key main calls, and `usage_reported` counts eligible calls returning token counters. `capture_issues.failed` counts conversations whose latest finished-turn save failed.
**SDK**: HTTP only.

### List Request Logs

`GET /context/admin/logs` · Auth: `OpenViking API Key`

Returns the latest visible model-route request metadata records, ordered newest-first. Logs never include message bodies, credentials, or raw error text.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `limit` | Query | integer | No | `200` | Maximum records to return (clamped to `1`–`1000`) |
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/logs?limit=50" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
[
  {
    "event": "request",
    "schema": 2,
    "time": 1796003600.5,
    "received_at": 1796003599.2,
    "request_id": "req_01abc",
    "method": "POST",
    "endpoint": "chat",
    "kind": "user",
    "model": "gpt-4o-mini",
    "stream": true,
    "status": 200,
    "upstream_attempted": true,
    "upstream_status": 200,
    "upstream_id": "openai",
    "credential_id": "3f9c01",
    "openviking_account": "team",
    "session": "sess_01",
    "protocol": "chat",
    "input_tokens": 1200,
    "output_tokens": 180,
    "cached_tokens": 600,
    "cache_write_tokens": 0,
    "duration_ms": 1240,
    "estimated_cost": {
      "totals": [
        {
          "currency": "USD",
          "amount": 0.012
        }
      ],
      "partial": false,
      "includes_summary": false
    }
  }
]
```

**Response fields**: Metadata groups cover identity/routing (`request_id`, `endpoint`, `kind`, `model`, `stream`, `upstream_id`, `credential_id`, `session`, `protocol`, `peer`, `session_source`), status/failover/errors (`status`, `499` on client abort, `error_reason`, `error_origin`, `error_class`, `upstream_error_code`, `stream_error`, `client_disconnected`, `failover[]`, `degradation`, `degradations`, `revocation_reason`, `bookkeeping_failed`), memory/tools/compaction (`recall_reason`, `recall_count`, `recall_ms`, `replay_hits`, `context_skip_reason` (why no context was added), `capture_status`, `capture_reason`, `capture_messages`, `openviking_session`, `tool_skip_reason`, `tool_stop_reason`, `tools[]` (one per gateway tool call: `round`, `name`, `outcome` `done` / `failed` / `skipped` / `unknown`, `reason`, `duration_ms`, `result_bytes`), `compaction_failed`, `context_tokens`, `context_window`), and usage/timings (`input_tokens` incl. cached/cache-write, `output_tokens`, `first_upstream_*` / `hidden_upstream_*`, `upstream_calls[]`, `read_ms` / `auth_ms` / `route_ms` / `prepare_ms` / `added_ms` / `upstream_ttfb_ms` / `first_chunk_ms` / `total_ms` / `compaction_ms`). `estimated_cost` is computed on read (omitted when no prices exist; `null` if unpriceable). Separately, when `snapshot_interval_seconds > 0`, gateway processes emit periodic `{"event": "snapshot", "schema": 1}` log lines with interval counters and no tenant IDs.
**SDK**: HTTP only.

### Get Client Guides

`GET /context/admin/guides` · Auth: `OpenViking API Key`

Returns the resolved gateway `base_url` that model clients should connect to, plus whether `public_url` is explicitly configured.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/guides" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "base_url": "http://127.0.0.1:1933/context",
  "public_url_configured": false
}
```

**Response fields**: `base_url` (`public_url` + `/context`, or request origin + `/context` when unset) and `public_url_configured` (`boolean`).
**SDK**: HTTP only.

### List Available Tools

`GET /context/admin/tools` · Auth: `OpenViking API Key`

Lists OpenViking MCP tools available to the caller's account. For non-dev `root`, the gateway queries with an account gateway key or falls back to the last cached catalog because OpenViking refuses `root` on `/mcp`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/tools" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
[
  {
    "name": "find",
    "description": "Search resources, memories, and skills by semantic query.",
    "annotations": {
      "readOnlyHint": true
    }
  }
]
```

**Response fields**: Array of tool descriptors (`name`, `description`, and optional `annotations`).
**SDK**: HTTP only.

## Upstreams

### List Upstreams

`GET /context/admin/upstreams` · Auth: `OpenViking API Key or Management Key`

Lists all configured model upstreams for the target account. Read-only views omit `api_key`, header values, and `header_names` (keeping `has_api_key` and `auth_mode`); editable views include `header_names`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or standalone management key only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/upstreams?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
[
  {
    "id": "openai",
    "revision": 1,
    "name": "OpenAI",
    "protocol": "chat",
    "base_url": "https://api.openai.com/v1",
    "append_endpoint_path": true,
    "models_url": null,
    "key_header": "authorization",
    "auth_mode": "managed",
    "models": ["gpt-4o-mini"],
    "aliases": {},
    "priority": 0,
    "enabled": true,
    "failover": false,
    "vendor": "openai",
    "allow_gateway_tools": true,
    "replay_reasoning": null,
    "coding_plan": false,
    "allow_coding_plan": false,
    "cache_min_tokens": 1024,
    "context_windows": {},
    "prices": {},
    "currency": "",
    "has_api_key": true
  }
]
```

**Response fields**: Array of public upstream objects (`api_key` and header values are never returned; `header_names` appears only for callers with write access).
**SDK**: HTTP only.

### Get Upstream

`GET /context/admin/upstreams/{identifier}` · Auth: `OpenViking API Key or Management Key`

Fetches one upstream configuration by its caller-assigned identifier.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Upstream identifier |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or standalone management key only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**Response**

```json
{
  "id": "openai",
  "revision": 1,
  "name": "OpenAI",
  "protocol": "chat",
  "base_url": "https://api.openai.com/v1",
  "append_endpoint_path": true,
  "models_url": null,
  "key_header": "authorization",
  "auth_mode": "managed",
  "models": ["gpt-4o-mini"],
  "aliases": {},
  "priority": 0,
  "enabled": true,
  "failover": false,
  "vendor": "openai",
  "has_api_key": true,
  "header_names": []
}
```

**Response fields**: Public upstream object (`header_names` included only when caller can write). Returns `404 not_found` if absent.
**SDK**: HTTP only.

### Put Upstream

`PUT /context/admin/upstreams/{identifier}` · Auth: `Management Key (or keyless local dev)`

Creates or replaces an upstream under `{identifier}` (unknown fields fail with `422 invalid_configuration`). Omitting `priority` preserves the stored value (`0` for new). `api_key` and `headers` are write-only: while `base_url` is unchanged, blank/omitted credentials are kept (an explicit `headers` object replaces the set, keeping stored values for blank entries); **changing `base_url` clears the stored `api_key` and all header values**.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Caller-chosen upstream ID |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |
| `name` | Body | string | Yes | `—` | Display name |
| `protocol` | Body | string | Yes | `—` | `"chat"`, `"anthropic"`, or `"responses"` |
| `base_url` | Body | string | Yes | `—` | HTTP(S) provider URL (Anthropic with `append_endpoint_path=true` must not end in `/v1`) |
| `models_url` | Body | string | No | `null` | Full model-list URL, for providers whose list is not under `base_url`; when unset, derived from `base_url`. Setting a new value, like changing `base_url`, clears stored `api_key` and `headers` unless resent |
| `api_key` | Body | string | No | `""` | Provider API key (write-only) |
| `headers` | Body | object | No | `{}` | Extra request headers (write-only) |
| `models` / `aliases` | Body | array / object | No | `[]` / `{}` | Model list and alias map |
| `priority` / `enabled` / `failover` | Body | integer / boolean / boolean | No | Stored or `0` / `true` / `false` | Routing order, active toggle, and failover-out flag (upgrade all replicas before sending `failover`) |
| `accept_unlisted` | Body | boolean | No | `false` | Also serve unlisted models when no upstream lists the requested one |
| `prices` / `currency` | Body | object / string | No | `{}` / `""` | Per-model pricing (`input`, `output`, `cache_read`, `cache_write`) and currency label; full schema in [Gateway Configuration](../config/gateway.md) |

**Request**

```bash
curl -X PUT "http://127.0.0.1:1933/context/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "OpenAI", "protocol": "chat", "base_url": "https://api.openai.com/v1", "api_key": "<provider-key>"}'
```

**Response**

```json
{
  "id": "openai",
  "revision": 1,
  "name": "OpenAI",
  "protocol": "chat",
  "base_url": "https://api.openai.com/v1",
  "append_endpoint_path": true,
  "models_url": null,
  "key_header": "authorization",
  "auth_mode": "managed",
  "models": [],
  "aliases": {},
  "priority": 0,
  "enabled": true,
  "failover": false,
  "vendor": "generic",
  "has_api_key": true,
  "header_names": []
}
```

**Response fields**: Saved editable upstream view (`has_api_key`, `header_names`, `revision`). Errors: `403 management_key_required` or `management_key_not_configured`, `422 invalid_configuration` (never echoes submitted secrets), `422 upstream_address_blocked` ([upstream addresses](../../agents/gateway/operations.md#upstream-egress)).
**SDK**: HTTP only.

### Delete Upstream

`DELETE /context/admin/upstreams/{identifier}` · Auth: `Management Key (or keyless local dev)`

Deletes an unused upstream. If any gateway key still references it, deletion fails with `409 in_use` (`key_count`); revoke those keys first or set `enabled: false`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Upstream identifier |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |

**Request**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**Response**

```json
{
  "deleted": true
}
```

**Response fields**: `deleted` (`true`). Returns `409 in_use` with `key_count` if keys reference this upstream.
**SDK**: HTTP only.

### Test Upstream

`POST /context/admin/upstreams/{identifier}/test` · Auth: `Management Key (or keyless local dev)`

Runs either a connection probe (`{}`, calling `GET /v1/models`, or `models_url` when set) or a small non-streaming generation check (`{"model": "<name>"}`, resolving aliases and attaching allowed OpenViking tools). Timeout is `min(upstream_timeout_seconds, 60s)`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Saved upstream identifier |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |
| `model` | Body | string | No | `null` | Omit (`{}`) for connection test; pass model name/alias for a live generation test |

**Request**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/upstreams/openai/test" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o-mini"}'
```

**Response**

```json
{
  "ok": true,
  "kind": "model",
  "status": 200,
  "reason": "passed",
  "url": "https://api.openai.com/v1/chat/completions"
}
```

**Response fields**: `ok`, `kind` (`"connection"` / `"model"`), optional `status`, `reason`, `url`, and on failure `response` (`http_version`, `status`, `reason`, `headers`, `body` capped at 16 KiB, optional `truncated`). Connection `reason`: `passed` / `models_unavailable` / `rate_limited` (`ok: true`), or `exact_endpoint_untestable`, `upstream_key_missing`, `upstream_key_rejected`, `invalid_response`, `model_request_rejected`, `upstream_address_blocked`, `upstream_unavailable` (`ok: false`). A model test passes on any well-formed reply of the protocol up to 1 MiB, including only reasoning, a tool call, or a reply cut at the token limit. Model tests also check `coding_plan_blocked` and return `ok: false` for `rate_limited` and `404`/`405`.
**SDK**: HTTP only.

### Fetch Upstream Models

`POST /context/admin/upstreams/{identifier}/models` · Auth: `Management Key (or keyless local dev)`

Sends one non-paginated model-list `GET` (`/models` for Chat/Responses; `/v1/models?limit=1000` with default `anthropic-version: 2023-06-01` for Anthropic; `models_url` as given when set; max 1 MiB body, timeout `min(upstream_timeout_seconds, 60s)`) without modifying the saved upstream.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Saved upstream identifier |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |

**Request**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/upstreams/openai/models" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**Response**

```json
{
  "ok": true,
  "reason": "passed",
  "url": "https://api.openai.com/v1/models",
  "kind": "models",
  "status": 200,
  "models": [
    "gpt-4o",
    "gpt-4o-mini"
  ]
}
```

**Response fields**: `ok`, `reason`, `url`, `kind` (`"models"`), deduplicated `models` (`string[]`), optional `status`, and optional `truncated` (`true` on `has_more` or > 1 MiB body). Unlike connection tests, `models_unavailable` and `rate_limited` return `ok: false`; an address refused by `upstream_egress: public` returns `upstream_address_blocked`. Returns `404 not_found` if absent.
**SDK**: HTTP only.

### Import Server VLM Settings

`POST /context/admin/upstreams/import-vlm` · Auth: `Management Key (or keyless local dev)`

Imports embedded OpenViking Server VLM credentials into the target account as upstreams with fixed IDs `vlm-<credential id>`. Repeat imports refresh server-owned fields (`base_url`, `api_key`, `headers`, `protocol`, `vendor`, `coding_plan`, `append_endpoint_path`, `key_header`) while preserving gateway-edited fields (`name`, `enabled`, `priority`, `models`, `aliases`, `context_windows`, `allow_coding_plan`, `failover`, `prices`, `currency`). `models_url` is reset to `null`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |

**Request**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/upstreams/import-vlm" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**Response**

```json
{
  "imported": [
    {
      "id": "vlm-default",
      "name": "default"
    }
  ],
  "needs_confirmation": [
    {
      "id": "vlm-coding",
      "name": "coding"
    }
  ],
  "skipped": [
    {
      "id": "vlm-codex",
      "reason": "openai_codex"
    }
  ]
}
```

**Response fields**: `imported`, `needs_confirmation` (Coding Plan upstreams awaiting `allow_coding_plan: true`), and `skipped` (`reason`: `"openai_codex"`, `"litellm_no_api_base"`, `"litellm_unsupported_route"`, `"upstream_address_blocked"`, or `"invalid_configuration"`). Errors: `404 vlm_import_unavailable` on standalone gateways, `403 management_key_required` or `management_key_not_configured` without write access.
**SDK**: HTTP only.

## Context Profiles

### List Context Profiles

`GET /context/admin/policies` · Auth: `OpenViking API Key or Management Key`

Lists all context profiles (`policies`) in the target account.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or standalone management key only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/policies?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
[
  {
    "id": "default",
    "revision": 1,
    "name": "Default",
    "recall": true,
    "profile": true,
    "soul": true,
    "capture": true,
    "context_types": ["memory", "resource", "skill"],
    "max_tokens": 1600,
    "score_threshold": 0.35,
    "compaction": true,
    "gateway_tools": true,
    "seal_secrets": false,
    "client_overrides": true
  }
]
```

**Response fields**: Array of saved context profile objects with storage `id` and `revision`. Full field defaults and bounds live in [Gateway Configuration](../config/gateway.md).
**SDK**: HTTP only.

### Get Context Profile

`GET /context/admin/policies/{identifier}` · Auth: `OpenViking API Key or Management Key`

Fetches a single context profile by identifier.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Context profile identifier |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or standalone management key only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/policies/default" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "id": "default",
  "revision": 1,
  "name": "Default",
  "recall": true,
  "profile": true,
  "soul": true,
  "capture": true,
  "context_types": ["memory", "resource", "skill"],
  "max_tokens": 1600,
  "score_threshold": 0.35,
  "compaction": true,
  "gateway_tools": true,
  "seal_secrets": false,
  "client_overrides": true
}
```

**Response fields**: Context profile object. Returns `404 not_found` if absent.
**SDK**: HTTP only.

### Put Context Profile

`PUT /context/admin/policies/{identifier}` · Auth: `Management Key (or keyless local dev)`

Creates or replaces a context profile under `{identifier}` (rejects unknown fields with `422 invalid_configuration`; ignores storage metadata `id` and `revision` if echoed back).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Caller-chosen profile ID |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |
| `name` | Body | string | No | `"Default"` | Display name |
| `recall` / `capture` / `compaction` | Body | boolean | No | `true` | Enable memory recall, conversation capture, and context compaction |
| `gateway_tools` / `seal_secrets` | Body | boolean | No | `true` / `false` | Enable OpenViking MCP tools and secret sealing (`seal_secrets` cannot be overridden by clients) |
| Other policy fields | Body | mixed | No | Defaults | `profile`, `soul`, `context_types`, `max_tokens`, `score_threshold`, `recall_peer_scope`, `client_overrides`, etc. (see [Gateway Configuration](../config/gateway.md)) |

**Request**

```bash
curl -X PUT "http://127.0.0.1:1933/context/admin/policies/strict?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Strict", "recall": true, "capture": true, "seal_secrets": true, "client_overrides": false}'
```

**Response**

```json
{
  "id": "strict",
  "revision": 1,
  "name": "Strict",
  "recall": true,
  "profile": true,
  "soul": true,
  "capture": true,
  "context_types": ["memory", "resource", "skill"],
  "max_tokens": 1600,
  "score_threshold": 0.35,
  "compaction": true,
  "gateway_tools": true,
  "seal_secrets": true,
  "client_overrides": false
}
```

**Response fields**: Saved context profile with incremented `revision`. Errors: `403 management_key_required` or `management_key_not_configured`, `422 invalid_configuration`.
**SDK**: HTTP only.

### Delete Context Profile

`DELETE /context/admin/policies/{identifier}` · Auth: `Management Key (or keyless local dev)`

Deletes an unused context profile. Fails with `409 in_use` (`key_count`) if gateway keys still bind to it.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Context profile identifier |
| `account_id` | Query | string | No | Caller account / `"default"` | Target account (root or management key) |

**Request**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/policies/strict?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**Response**

```json
{
  "deleted": true
}
```

**Response fields**: `deleted` (`true`). Returns `409 in_use` (`key_count`) when referenced by keys.
**SDK**: HTTP only.

## Gateway Keys & Capture

### List Gateway Keys

`GET /context/admin/keys` · Auth: `OpenViking API Key`

Lists gateway keys visible to the caller (users see only their own keys; admins and root see all keys in the target account). Key secrets and underlying OpenViking keys are never returned.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/keys?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
[
  {
    "id": "3f9c01",
    "name": "Alice laptop",
    "user_id": "alice",
    "policy_id": "default",
    "upstream_ids": ["openai"],
    "models": [],
    "default_peer_id": null,
    "prefix": "ovgw_Xk2pQ7a",
    "created_at": 1760000000.0,
    "revision": 1
  }
]
```

**Response fields**: Array of key metadata objects without `key` or `openviking_key`.
**SDK**: HTTP only.

### Get Gateway Key

`GET /context/admin/keys/{identifier}` · Auth: `OpenViking API Key`

Fetches metadata for one visible gateway key without its secret.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Gateway key identifier (`id`) |
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl "http://127.0.0.1:1933/context/admin/keys/3f9c01?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "id": "3f9c01",
  "name": "Alice laptop",
  "user_id": "alice",
  "policy_id": "default",
  "upstream_ids": ["openai"],
  "models": [],
  "default_peer_id": null,
  "prefix": "ovgw_Xk2pQ7a",
  "created_at": 1760000000.0,
  "revision": 1
}
```

**Response fields**: Key metadata object without `key`. Returns `404 not_found` if absent or outside caller's visibility.
**SDK**: HTTP only.

### Issue Gateway Key

`POST /context/admin/keys` · Auth: `OpenViking API Key`

Issues an immutable gateway key bound to a user's OpenViking API key, context profile, and allowed upstreams (no `PUT`—reissue and revoke to change settings). Self-issuing binds the caller's own OpenViking key; admin/root issuing for another user reads their key from OpenViking (`409 user_key_unreadable` if hashed—supply `openviking_key`). Root keys cannot back gateway keys except `default/default` in local dev. Keys are automatically removed if the bound user is deleted or rotates their OpenViking key.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account | Target account (root only) |
| `name` | Body | string | Yes | `—` | Display name |
| `policy_id` | Body | string | Yes | `—` | Existing context profile ID |
| `upstream_ids` | Body | string[] | Yes | `—` | One or more existing upstream IDs |
| `models` | Body | string[] | No | `[]` | Allowed model names/aliases (`[]` allows all) |
| `user_id` | Body | string | No | Caller `user_id` | Target OpenViking user (required for root unless `openviking_key` is provided) |
| `openviking_key` | Body | string | No | `""` | Target user's OpenViking API key when OpenViking stores only hashes |
| `default_peer_id` | Body | string | No | `null` | Fallback peer ID when `X-OpenViking-Actor-Peer` is omitted |

**Request**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/keys?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Alice laptop", "user_id": "alice", "policy_id": "default", "upstream_ids": ["openai"]}'
```

**Response**

```json
{
  "id": "3f9c01",
  "name": "Alice laptop",
  "user_id": "alice",
  "policy_id": "default",
  "upstream_ids": ["openai"],
  "models": [],
  "default_peer_id": null,
  "prefix": "ovgw_Xk2pQ7a",
  "created_at": 1760000000.0,
  "revision": 1,
  "key": "ovgw_Xk2pQ7a_secret"
}
```

**Response fields**: Returns the full `key` secret **once**; save it immediately. Errors: `400 unknown_user` / `unknown_policy` / `unknown_upstream` / `user_required`, `403 forbidden` / `other_account` / `root_key_not_allowed`, `409 user_key_unreadable`.
**SDK**: HTTP only.

### Revoke Gateway Key

`DELETE /context/admin/keys/{identifier}` · Auth: `OpenViking API Key`

Revokes a visible gateway key immediately while preserving the user's conversation state and logs.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Gateway key identifier (`id`) |
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/keys/3f9c01?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "deleted": true
}
```

**Response fields**: `deleted` (`true`). Returns `404 not_found` if key belongs to another user for non-admin callers.
**SDK**: HTTP only.

### Reset Conversation Capture

`POST /context/admin/keys/{identifier}/capture/reset` · Auth: `OpenViking API Key`

Resets gateway capture state for one conversation so the next completed turn writes the full history to a new OpenViking session.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `identifier` | Path | string | Yes | `—` | Gateway key identifier (`id`) |
| `account_id` | Query | string | No | Caller account | Target account (root only) |
| `session` | Body | string | Yes | `—` | Session ID from `X-OpenViking-Session` or request logs (1–128 chars) |
| `protocol` | Body | string | Yes | `—` | Conversation protocol: `"chat"`, `"anthropic"`, or `"responses"` |

**Request**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/keys/3f9c01/capture/reset" \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session": "sess_01", "protocol": "chat"}'
```

**Response**

```json
{
  "status": "ready",
  "message": "Capture will resync from the next request history"
}
```

**Response fields**: `status` (`"ready"`) and `message`. Returns `404 not_found` if the key or conversation is absent.
**SDK**: HTTP only.

## Data Deletion

### Delete User Gateway Data

`DELETE /context/admin/users/{user_id}/data` · Auth: `Admin / Root`

Revokes all gateway keys belonging to `{user_id}` and deletes their gateway conversation state and request logs. Already-stored OpenViking sessions and memories are untouched.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `user_id` | Path | string | Yes | `—` | Target user ID within the account |
| `account_id` | Query | string | No | Caller account | Target account (root only) |

**Request**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/users/alice/data?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "deleted": true
}
```

**Response fields**: `deleted` (`true`). Returns `403 forbidden` for ordinary `user` callers.
**SDK**: HTTP only.

### Delete Account Gateway Data

`DELETE /context/admin/account/data` · Auth: `Root`

Deletes all gateway upstreams, context profiles, gateway keys, conversation state, and request logs for the target account. Already-stored OpenViking sessions and memories are untouched.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | Caller account | Target account to purge |

**Request**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/account/data?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**Response**

```json
{
  "deleted": true
}
```

**Response fields**: `deleted` (`true`). Returns `403 forbidden` for non-root callers.
**SDK**: HTTP only.

## Host Upstream Checks {#host-upstream-checks}

`POST /context/host/upstreams/test` · `POST /context/host/upstreams/models` · Auth: `None (host only, by network policy)`

With [`host_routing: true`](../../agents/gateway/operations.md#host-routing), a fronting service can check an upstream the gateway has not saved. The results match [Test Upstream](#test-upstream) and [Fetch Upstream Models](#fetch-upstream-models), except that no OpenViking tools are attached and a Claude subscription token is reported as `reason: "oauth_credential_unsupported"`. Nothing is written: no upstream, request record, or logged key.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `upstream` | Body | object | Yes | `—` | Fields of an `X-OpenViking-Upstreams` entry (`id` optional) |
| `model` | Body | string | No | `null` | Run a model test instead of a connection test; ignored by `/models` |

**Request**

```bash
curl -X POST "http://127.0.0.1:1935/context/host/upstreams/test" \
  -H "Content-Type: application/json" \
  -d '{"upstream": {"protocol": "chat", "base_url": "https://models.example.com/v1", "api_key": "<provider-key>"}, "model": "example-model"}'

curl -X POST "http://127.0.0.1:1935/context/host/upstreams/models" \
  -H "Content-Type: application/json" \
  -d '{"upstream": {"protocol": "chat", "base_url": "https://models.example.com/v1", "api_key": "<provider-key>"}}'
```

**Response**

```json
{
  "ok": true,
  "status": 200,
  "url": "https://models.example.com/v1/chat/completions",
  "kind": "model",
  "reason": "passed"
}
```

**Response fields**: As above. An invalid body returns `422 invalid_configuration`, naming at most the field.
**SDK**: HTTP only.

## Error Reasons

Match on stable top-level `reason`, not English `detail`. Unclassified errors use `openviking_http_<status>` or `gateway_http_<status>`; disabled gateways return `404`.

### Management API Errors

| HTTP | `reason` | Cause |
|---|---|---|
| 400 | `unknown_user`, `unknown_policy`, `unknown_upstream`, `user_required` | Referenced entity missing, or root omitted `user_id` and `openviking_key` |
| 401 | `management_key_invalid`, `credential_conflict`, `openviking_http_401`, `openviking_identity_missing` | Bad management key, conflicting `X-API-Key` vs `Authorization: Bearer`, or rejected/unmapped OpenViking API key |
| 403 | `management_key_required`, `management_key_not_configured`, `trusted_mode_unsupported`, `other_account`, `forbidden`, `root_key_not_allowed` | Management key missing from the request or the deployment, insufficient privilege, cross-account scope violation, or unsupported auth mode |
| 404 | `not_found`, `vlm_import_unavailable` | Resource invisible/absent, or standalone VLM import attempted |
| 409 | `in_use` (`key_count`), `user_key_unreadable` | Object referenced by keys, or hashed user key requires `openviking_key` |
| 422 | `invalid_configuration` | Invalid body or `base_url` (never echoes submitted secrets) |
| 422 | `upstream_address_blocked` | `upstream_egress: public` refuses a `base_url` or `models_url` that is not HTTPS or names a non-public IP |
| 503 | `openviking_unavailable`, `openviking_unreachable`, `openviking_timeout`, `openviking_version_mismatch` (`required_version`) | OpenViking unreachable, timed out, or older than standalone gateway requires |

### Model Route Errors {#model-route-errors}

Gateway-generated errors on `/context/v1/*`, `/context/api/v3/*`, and `/context/api/compatible/v1/*` return `{"reason": "...", "detail": "...", "request_id": "..."}` (provider errors relay unchanged; WebSocket on Responses returns empty `426`, logged as `websocket_unsupported`). When [diagnostics](../../agents/gateway/connect-clients.md#response-diagnostics) are on for the request, the error body also has `openviking_diagnostics`.

| Origin | HTTP & `reason` |
|---|---|
| `openviking` | `401` `openviking_key_invalid`, `openviking_identity_missing`; `402` `openviking_not_ordered`; `403` `openviking_forbidden`, `root_key_not_allowed`, `trusted_mode_unsupported`; `429` `openviking_rate_limited`; `503` `openviking_unavailable`, `openviking_timeout`, `openviking_version_mismatch`, `secret_seal_failed`; `502` `secret_unseal_failed`; varies `openviking_error` |
| `gateway` | `400` `model_missing`, `context_override_invalid`, `host_upstreams_invalid`, `host_profile_invalid`, `peer_invalid`, `session_prefix_invalid`, `secret_seal_invalid_request`; `401` `gateway_key_invalid`, `credential_conflict`, `upstream_key_missing`; `403` `oauth_credential_unsupported`, `model_not_allowed`, `context_override_not_allowed`, `policy_unavailable`, `upstream_url_not_allowed`, `upstream_address_blocked`, `response_upstream_disallowed`, `coding_plan_disabled`; `404` `no_matching_upstream`, `upstream_endpoint_mismatch`, `response_unknown`; `413` `body_too_large`; `415` `compressed_body_unsupported`; `500` `internal_error`; `502` `tool_loop_limit`; `503` `store_unavailable`, `gateway_overloaded` (`Retry-After: 1`); `504` `tool_loop_timeout` |
| `upstream` | `502` `upstream_unreachable`, `upstream_disconnected`, `tool_upstream_invalid`, `tool_upstream_incomplete`, `tool_upstream_stream_error`, `tool_call_invalid`; `504` `upstream_timeout` |

## Related Documentation

- [Gateway Configuration](../config/gateway.md)
- [Gateway Overview](../../agents/gateway/overview.md)
- [Studio Management](../../agents/gateway/studio-management.md)
- [Gateway Operations](../../agents/gateway/operations.md)
