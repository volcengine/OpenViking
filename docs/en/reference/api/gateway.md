---
description: HTTP API reference for managing gateway upstreams, context profiles, keys, overview, and request logs.
---

# OpenViking Gateway Management API

HTTP contract for configuring gateway upstreams, context profiles (`policies`), gateway keys, permissions, usage overview, and request logs. All endpoints live under `/gateway/admin/` on the embedded OpenViking Server port (`1933`) or standalone gateway port (`1935`). Model clients instead call `/gateway/v1/*`, `/gateway/api/v3/*`, or `/gateway/api/compatible/v1/*` (see [Connect Clients](../../guides/gateway/connect-clients.md)).

## Authentication & Scope

Send an OpenViking API key in `X-API-Key` or `Authorization: Bearer` (identity cached ≤ 30s; local dev runs as root `default/default`; `trusted` mode is unsupported). All endpoints accept optional `?account_id=<id>` for root to target another account; admins and users are restricted to their own account.

When a gateway management key is configured, mutating or testing upstreams/policies and importing VLM settings require `X-OpenViking-Gateway-Management-Key` (even for admin/root; an invalid key returns `401 management_key_invalid`). The management key alone works for `/access` and upstream/policy reads/writes (`account_id` defaults to `default`), but issuing keys and reading logs/overview always require an OpenViking identity.

| Operation | Without Management Key | With Management Key |
|-----------|------------------------|---------------------|
| Read upstreams & policies | Account users | Account users, or management key alone (any account) |
| Write/delete upstreams & policies; test/fetch models | Account users | Management key required |
| Import OpenViking VLM settings | Embedded root | Management key required (embedded only) |
| Issue/read/revoke keys; reset capture | User: self; Admin: account; Root: target account | Same (management key adds no rights) |
| Read overview & logs | User: self; Admin/Root: account | Same (OpenViking identity required) |
| Delete user / account gateway data | User data: Admin or Root; Account data: Root | Same |

Read-only upstream views omit `api_key`, header values, and header names (retaining `has_api_key` and `auth_mode`).

## Endpoint Summary

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/gateway/admin/access` | Caller permissions, role, scope, and warnings |
| GET | `/gateway/admin/overview` | Aggregated usage, cache, recall, capture issues, OpenViking status, and cost (`?today_start=`) |
| GET | `/gateway/admin/logs` | Latest visible request metadata records, newest first (`?limit=`, 1–1000, default 200) |
| GET | `/gateway/admin/guides` | Resolved client `base_url` and `public_url_configured` |
| GET | `/gateway/admin/tools` | OpenViking tools visible to the caller (root uses an account gateway key or cached catalog) |
| GET | `/gateway/admin/upstreams` | List upstreams for the target account |
| GET | `/gateway/admin/upstreams/{identifier}` | Get one upstream |
| PUT | `/gateway/admin/upstreams/{identifier}` | Create or replace an upstream |
| DELETE | `/gateway/admin/upstreams/{identifier}` | Delete an unused upstream (`409 in_use` if referenced by keys) |
| POST | `/gateway/admin/upstreams/{identifier}/test` | Run a connection (`{}`) or generation (`{"model":"..."}`) test |
| POST | `/gateway/admin/upstreams/{identifier}/models` | Fetch deduplicated model IDs from a saved upstream |
| POST | `/gateway/admin/upstreams/import-vlm` | Import embedded OpenViking Server VLM credentials as upstreams |
| GET | `/gateway/admin/policies` | List context profiles (`policies`) |
| GET | `/gateway/admin/policies/{identifier}` | Get one context profile |
| PUT | `/gateway/admin/policies/{identifier}` | Create or replace a context profile |
| DELETE | `/gateway/admin/policies/{identifier}` | Delete an unused context profile (`409 in_use` if referenced by keys) |
| GET | `/gateway/admin/keys` | List visible gateway keys (without secret) |
| GET | `/gateway/admin/keys/{identifier}` | Get one visible gateway key |
| POST | `/gateway/admin/keys` | Issue a gateway key (returns full `key` secret once) |
| DELETE | `/gateway/admin/keys/{identifier}` | Revoke a gateway key (preserves user data) |
| POST | `/gateway/admin/keys/{identifier}/capture/reset` | Reset conversation capture to start a new OpenViking session |
| DELETE | `/gateway/admin/users/{user_id}/data` | Revoke all of a user's keys and delete their gateway state and logs |
| DELETE | `/gateway/admin/account/data` | Delete all gateway objects, keys, conversation state, and logs for an account |

## Access, Overview & Logs

**HTTP API**

```bash
curl "http://127.0.0.1:1933/gateway/admin/access" -H "X-API-Key: $OPENVIKING_API_KEY"
curl "http://127.0.0.1:1933/gateway/admin/overview?today_start=1796000400" -H "X-API-Key: $OPENVIKING_API_KEY"
curl "http://127.0.0.1:1933/gateway/admin/logs?limit=50" -H "X-API-Key: $OPENVIKING_API_KEY"
```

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

Standalone gateways connected to public OpenViking without a management key report `public_openviking_without_management_key` in `warnings`.

- **Request log records (`/logs`)**: Metadata only (`event: "request"`, `schema: 2`), never message bodies, secrets, or error text. Every model route call (except `.../models`) writes one record covering:
  - Identity & routing: `request_id`, `time`, `received_at`, `method`, `endpoint` (`messages|count_tokens|chat|responses|responses_item|other`), `kind` (`user|continuation|auxiliary|subagent|count|passthrough`), `model`, `stream`, `upstream_id`, `credential_id`, `openviking_account`, `session`, `protocol`, `peer`, `session_source` (`header|reply_match|new`).
  - Status, failover & errors: `status` (`499` on client abort), `upstream_attempted`, `upstream_status`, `error_reason`, `error_origin` (`gateway|openviking|upstream|client`), `error_class`, `upstream_error_code`, `stream_error`, `client_disconnected`, `failover` (`[{upstream_id, status, reason, kind?}]`), `degradation`, `degradations`, `revocation_reason`, `bookkeeping_failed`.
  - Memory, tools & compaction: `recall_reason`, `recall_count`, `recall_ms`, `replay_hits`, `capture_status` (`active|disabled|failed`), `capture_reason`, `capture_messages`, `openviking_session`, `tool_skip_reason`, `tool_stop_reason`, `compaction_failed`, `context_tokens`, `context_window`.
  - Usage & timings: `input_tokens` (includes cached/cache-write), `output_tokens`, `cached_tokens`, `cache_write_tokens`, `first_upstream_*` / `hidden_upstream_*`, `upstream_calls[]` (per-call `kind`, `upstream_id`, `model`, `auth_mode`, raw `usage`, status/error), `duration_ms`, `read_ms`, `auth_ms`, `route_ms`, `prepare_ms`, `added_ms`, `upstream_ttfb_ms`, `first_chunk_ms`, `total_ms`, `compaction_ms`.
- **Cost estimates**: Computed on read from configured upstream `prices` and `currency` without currency conversion. `/logs` adds `estimated_cost` (`{"totals":[{"currency":"USD","amount":0.012}],"partial":false,"includes_summary":false}` or `null`; omitted when no prices exist). `/overview` aggregates up to `request_log_limit` (default `10,000`) records—returning `degradations`, `capture_issues`, `cache_alerts`, `openviking`, `log_retention_days`, and `cost` (`scope`: `today` when `?today_start=` is at/after the oldest loaded record else `recent`, `since`, `request_count`, `totals`, `models`, `usage_reported`, `usage_eligible`):

```json
{
  "cost": {
    "scope": "recent",
    "since": 1796000400,
    "request_count": 12,
    "totals": [{"currency": "USD", "amount": 0.24}],
    "models": [{"model": "example-model", "currency": "USD", "amount": 0.24}],
    "usage_reported": 8,
    "usage_eligible": 10
  }
}
```

- **Process status line**: When `snapshot_interval_seconds > 0`, each gateway emits periodic JSON snapshots (`event: "snapshot"`, `schema: 1`) with interval counts (`inflight_requests`, `inflight_streams`, `requests`, `errors`, `degradations`, `stream_errors`, `rejected_overload`, `records_unlogged`, `records_failed`, `records_dropped`, `store_errors`, `openviking`, `capture`) and no tenant/request IDs.

## Upstreams & Context Profiles

Caller chooses `{identifier}`. `PUT` replaces the full object and rejects unknown fields; field schemas and defaults live in [Gateway Configuration](../config/gateway.md).

- **Upstreams**: Omitting `priority` on `PUT` preserves the stored value (`0` for new upstreams). `failover: true` (default `false`) enables failover away from that upstream (upgrade all gateway replicas before sending `failover`). `api_key` and `headers` are write-only: keeping `base_url` unchanged preserves blank/omitted credentials (an explicit `headers` object replaces the set, keeping stored values for empty-string entries); **changing `base_url` clears stored `api_key` and all header values**. Editable views return `has_api_key` and `header_names`.
- **`POST /gateway/admin/upstreams/{identifier}/test`**: Requires write access; timeout `min(upstream_timeout, 60s)`. `{}` tests `GET /v1/models`; `{"model":"<name>"}` sends a small non-streaming generation request (resolving aliases and attaching allowed OpenViking tools). Returns `{ok, kind: "connection"|"model", status?, reason, url, response?}` (failed `response` caps body at 16 KiB). Connection `reason` values: `passed`/`models_unavailable`/`rate_limited` (`ok: true`), or `exact_endpoint_untestable`, `upstream_key_missing`, `upstream_key_rejected`, `invalid_response`, `model_request_rejected`, `upstream_unavailable` (`ok: false`). Model tests additionally check `coding_plan_blocked` and treat `rate_limited`/`404`/`405` as `ok: false`.
- **`POST /gateway/admin/upstreams/{identifier}/models`**: Requires write access; sends one non-paginated model-list `GET` (`/models` for Chat/Responses; `/v1/models?limit=1000` with default `anthropic-version: 2023-06-01` for Anthropic; max 1 MiB body). Returns `{ok, reason, url, kind: "models", models: string[], status?, truncated?}` without mutating the stored upstream (`models_unavailable` and `rate_limited` return `ok: false`).
- **`POST /gateway/admin/upstreams/import-vlm`**: Embedded deployments only (`404 vlm_import_unavailable` standalone). Creates/refreshes `vlm-<credential id>` while preserving gateway-edited fields (`name`, `enabled`, `priority`, `models`, `aliases`, `context_windows`, `allow_coding_plan`, `failover`, `prices`, `currency`). Returns `{"imported":[...],"needs_confirmation":[...],"skipped":[{"id":"...","reason":"openai_codex|litellm_no_api_base|litellm_unsupported_route|invalid_configuration"}]}`.

**HTTP API**

```bash
curl -X PUT "http://127.0.0.1:1933/gateway/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" -H "Content-Type: application/json" \
  -d '{"name":"OpenAI","protocol":"chat","base_url":"https://api.openai.com/v1","api_key":"<provider-key>"}'

curl -X POST "http://127.0.0.1:1933/gateway/admin/upstreams/openai/test" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini"}'
```

## Gateway Keys & Data Deletion

Gateway keys are immutable (no `PUT`); to change settings, issue a new key and revoke the old one. Self-issuing binds the caller's own OpenViking key; admin/root issuing for another user reads their key from OpenViking (if hashed, returns `409 user_key_unreadable`—pass `openviking_key`). Root keys cannot bind to gateway keys except `default/default` in local dev. Keys are automatically removed if the bound OpenViking user is deleted or rotates their key.

**`POST /gateway/admin/keys` request body**

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `name` | string | Yes | Display name |
| `policy_id` | string | Yes | Context profile ID |
| `upstream_ids` | string[] | Yes | One or more allowed upstream IDs |
| `models` | string[] | No | Allowed model names/aliases (`[]` allows all) |
| `user_id` | string | No | Target OpenViking user (defaults to caller; required for root unless `openviking_key` is given) |
| `openviking_key` | string | No | Target user's OpenViking API key when unreadable by admin/root |
| `default_peer_id` | string | No | Fallback peer when `X-OpenViking-Actor-Peer` is absent |

**HTTP API**

```bash
curl -X POST "http://127.0.0.1:1933/gateway/admin/keys?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Alice laptop","user_id":"alice","policy_id":"default","upstream_ids":["openai"]}'
```

```json
{
  "id": "3f9c01",
  "name": "Alice laptop",
  "user_id": "alice",
  "policy_id": "default",
  "upstream_ids": ["openai"],
  "models": [],
  "prefix": "ovgw_Xk2pQ7a",
  "created_at": 1760000000.0,
  "revision": 1,
  "key": "ovgw_Xk2pQ7a_secret"
}
```

- **Reset capture (`POST /gateway/admin/keys/{identifier}/capture/reset`)**: Body `{"session":"<id>","protocol":"chat|anthropic|responses"}`. Returns `{"status":"ready","message":"..."}` (or `404 not_found`); next completed turn writes full history to a new OpenViking session.
- **Delete data (`DELETE /gateway/admin/users/{user_id}/data`, `DELETE /gateway/admin/account/data`)**: Clears gateway conversation state, logs, and keys (plus objects on account delete); already-stored OpenViking sessions and memories are untouched.

## Error Reasons

Match on stable top-level `reason`, not English `detail`. Unclassified errors use `openviking_http_<status>` or `gateway_http_<status>`. Disabled gateways return `404`.

### Management API Errors

| HTTP | `reason` | Cause |
|------|----------|-------|
| 400 | `unknown_user`, `unknown_policy`, `unknown_upstream`, `user_required` | Missing referenced entity, or root omitted `user_id`/`openviking_key` |
| 401 | `management_key_invalid`, `openviking_http_401`, `openviking_identity_missing` | Bad management key or rejected/unmapped OpenViking API key |
| 403 | `management_key_required`, `trusted_mode_unsupported`, `other_account`, `forbidden`, `root_key_not_allowed`, `vlm_import_forbidden` | Insufficient privilege, wrong scope, or unsupported auth mode |
| 404 | `not_found`, `vlm_import_unavailable` | Resource invisible/absent, or standalone VLM import attempted |
| 409 | `in_use` (`key_count`), `user_key_unreadable` | Object still bound to keys, or hashed user key requires `openviking_key` |
| 422 | `invalid_configuration` | Invalid body or `base_url` (never echoes submitted secrets) |
| 503 | `openviking_unavailable`, `openviking_unreachable`, `openviking_timeout`, `openviking_version_mismatch` (`required_version`) | OpenViking unreachable, timed out, or too old for standalone gateway |

### Model Route Errors

Gateway-generated errors on `/gateway/v1/*`, `/gateway/api/v3/*`, and `/gateway/api/compatible/v1/*` return `{"reason":"...","detail":"...","request_id":"..."}` (provider errors relay unchanged; WebSocket on Responses returns empty `426` logged as `websocket_unsupported`).

| Origin | HTTP & `reason` |
|--------|-----------------|
| `openviking` | `401` `openviking_key_invalid`, `openviking_identity_missing`; `402` `openviking_not_ordered`; `403` `openviking_forbidden`, `root_key_not_allowed`, `trusted_mode_unsupported`; `429` `openviking_rate_limited`; `503` `openviking_unavailable`, `openviking_timeout`, `openviking_version_mismatch`, `secret_seal_failed`; `502` `secret_unseal_failed`; varies `openviking_error` |
| `gateway` | `400` `model_missing`, `context_override_invalid`, `peer_invalid`, `secret_seal_invalid_request`; `401` `gateway_key_invalid`, `upstream_key_missing`; `403` `oauth_credential_unsupported`, `model_not_allowed`, `context_override_not_allowed`, `policy_unavailable`, `upstream_url_not_allowed`, `response_upstream_disallowed`, `coding_plan_disabled`; `404` `no_matching_upstream`, `upstream_endpoint_mismatch`, `response_unknown`; `413` `body_too_large`; `415` `compressed_body_unsupported`; `500` `internal_error`; `502` `tool_loop_limit`; `503` `store_unavailable`, `gateway_overloaded` (with `Retry-After: 1`); `504` `tool_loop_timeout` |
| `upstream` | `502` `upstream_unreachable`, `upstream_disconnected`, `tool_upstream_invalid`, `tool_upstream_incomplete`, `tool_upstream_stream_error`, `tool_call_invalid`; `504` `upstream_timeout` |

## Related Documentation

- [Gateway Configuration](../config/gateway.md)
- [Gateway Overview](../../guides/gateway/overview.md)
- [Studio Management](../../guides/gateway/studio-management.md)
- [Gateway Operations](../../guides/gateway/operations.md)
