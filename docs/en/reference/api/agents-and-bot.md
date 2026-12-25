---
description: HTTP API reference for Context Compilation, Agent Runtime execution protocol, and VikingBot proxy endpoints.
---

# Agent Runtime & VikingBot API

HTTP reference for OpenViking Context Compilation (`/api/v1/compile/*`), retired Compile proxy routes (`/bot/v1/compile*`), the external Agent Runtime execution protocol (`/runtime/v1/*`), and the VikingBot proxy (`/bot/v1/*`). See [HTTP API & SDK Conventions](overview.md) for authentication headers and the standard `{status, result}` response envelope.

## Endpoint Overview

| Domain | Path Prefix | Endpoints |
|---|---|---|
| [Compile API](#compile-api) | `/api/v1/compile/*` | [`POST` Create Config](#create-compile-configuration) · [`POST` Trigger Run](#trigger-compile-run) · [`GET` Get Config](#get-compile-configuration) · [`POST` Update Config](#update-compile-configuration) · [`GET` List Configs](#list-compile-configurations) · [`GET` List Runs](#list-compile-runs) · [`GET` Get Run](#get-compile-run) · [`GET` Run Outputs](#list-compile-run-outputs) · [`GET` Capabilities](#check-compile-capabilities) · [`GET` Submission](#get-submission-by-idempotency-key) · [`POST` Embeddings](#compute-compile-routing-embeddings) |
| [Retired Compile Proxy Routes](#retired-compile-proxy-routes) | `/bot/v1/compile*` | [`POST` Create (Retired)](#retired-create-compile-via-bot-proxy) · [`GET` Get Task (Retired)](#retired-get-compile-task-via-bot-proxy) · [`POST` Cancel Task (Retired)](#retired-cancel-compile-task-via-bot-proxy) |
| [Agent Runtime Execution Protocol](#agent-runtime-execution-protocol) | `/runtime/v1/tasks/*` | [`POST` Create Task](#create-runtime-task) · [`POST` Task Status](#get-runtime-task-status) · [`POST` Cancel Task](#cancel-runtime-task) · [`POST` Archive Task](#archive-runtime-task) |
| [VikingBot Proxy API](#vikingbot-proxy-api) | `/bot/v1/*` | [`GET` Health](#bot-health-check) · [`POST` Chat](#send-bot-chat-message) · [`POST` Stream Chat](#stream-bot-chat-sse) · [`POST` Feedback](#submit-bot-feedback) · [`POST` Interrupt](#interrupt-bot-session) · [`POST` Steer](#steer-bot-session) |

## Compile API

OpenViking owns Compile configuration, snapshots, rollback recovery, and task lifecycles; the configured Agent Runtime executes resolved plans.

- **Naming**: `compile_name` allows Han characters, ASCII letters, digits, `_`, and `-` (case-sensitive, unique per `(account, user)`, no leading `-`, ≤ 64 chars ASCII-only / ≤ 32 chars with Han; spaces normalize to `_`; immutable). Accepted runs return a `cmp_`-prefixed `task_id`.
- **Directory rules**: Ordinary Compile requires each `from` (1–100 distinct dirs) to be disjoint from `to` (neither ancestor nor descendant), rejects `compile_target=true` on any strict ancestor/descendant of `to` (reusing `to` itself is allowed), and forbids `viking://user/{user_id}/memories/experiences` or its descendants as `to`. Independent `skill="memory"` mode (no `from`) bypasses these constraints.

### Create Compile Configuration

`POST /api/v1/compile/create` · Auth: `Any authenticated user`

Saves a named Compile configuration (and optional schedule) and creates `to` if needed without starting a run. Duplicate names for the same user return a conflict.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `compile_name` | Body | string | Yes | `—` | Unique configuration name (spaces normalize to `_`; immutable) |
| `from` | Body | string[] | Yes | `—` | 1–100 distinct readable source directory URIs |
| `to` | Body | string | Yes | `—` | Writable output directory URI disjoint from `from` |
| `skill` | Body | string | Yes | `—` | Readable Skill directory or `SKILL.md` URI |
| `instruction` | Body | string \| null | No | `null` | Extra prompt instructions (`null` uses Skill default) |
| `args` | Body | object | No | `null` | Runtime args; `owner_user_id` is GLOBAL-only (`403` for users); `auto_update` / `update_schedule` (`frequency`: `"daily"`\|`"weekly"`\|`"hourly"`, times and weekdays in UTC, `interval_hours` 1–23 required for `hourly`, optional `weekday` 1–7, `hour` 0–23, `minute` 0–59) require `compile_api.scheduler_enabled=true` and Redis CacheRuntime |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/compile/create \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": "Organize evidence into a knowledge base.",
    "args": {
      "auto_update": true,
      "update_schedule": {"frequency": "daily", "hour": 10, "minute": 0}
    }
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "compile_name": "research-summary"
  }
}
```

**Response fields**: Returns `200 OK` with normalized `result.compile_name`. Schedule controls are stored separately from Runtime `args`. For `daily` and `weekly`, supplying only `frequency` assigns a fixed time between `00:00` and `03:59` UTC. For `hourly`, `interval_hours` sets the interval in hours (1–23). If `minute` is omitted, the server randomly assigns a fixed minute (0–59).
**SDK**: Python `client.create_compile_task(from_uris, to, skill, compile_name=..., options=...)` · TypeScript `client.createCompileTask(input)` · Go `client.CreateCompileTask(ctx, compileName, input)`

### Trigger Compile Run

`POST /api/v1/compile` · Auth: `Any authenticated user`

Queues an asynchronous Compile execution (`202 Accepted`) from a saved `compile_name` (recommended), or runs a deprecated one-off full compile (`from`, `to`, `skill`, optional `instruction`/`args`; returns RFC 9745 `Deprecation` and `Link` headers without modifying saved configs). Also supports in-place `skill="memory"` mode without `from`. Poll status via `GET /api/v1/tasks/{task_id}`.

For [rule compilation](rules.md), set `to` to `viking://~/memories/rules` and supply `instruction` or `from`. Omit `skill`, `args` and `compile_name`. Rule requests with `Idempotency-Key` return HTTP 400 (`INVALID_ARGUMENT`) without creating a task. Rule tasks cannot be retrieved via `/api/v1/compile/submissions/{key}`. Use `GET /api/v1/tasks/{task_id}` for status and `POST /api/v1/tasks/{task_id}/cancel` to request cancellation.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `Idempotency-Key` | Header | string | No | `null` | Except for rule compilation, use 16–128 chars `[A-Za-z0-9:._-]` for safe retry and lookup via `/submissions/{key}` (`409` on parameter mismatch) |
| `X-Request-Id` | Header | string | No | `null` | Request correlation ID forwarded to Runtime as `X-Tt-Logid` |
| `compile_name` | Body | string | Conditional | `null` | Saved configuration name (send only `compile_name` and optional `args`) |
| `from` / `to` / `skill` / `instruction` | Body | array / string | Conditional | `null` | [Rule inputs](rules.md) or deprecated one-off full inputs (cannot be combined with `compile_name`) |
| `args` | Body | object | No | `null` | Named runs support `is_full_mode` (only the boolean `true` forces a full compile for this run), `session-id` (resume a local conversation), `loop_turn` (maximum turns per compile worker `max(150, loop_turn)`), and `owner_user_id` (GLOBAL only). Scheduling fields and server-owned keys (`mode`, `last_compile_time`, `changes`) are unsupported. |

Use `args.is_full_mode` only when running a saved configuration by name. The API returns `400 INVALID_ARGUMENT` for non-boolean values (including `null`) or if you supply this field when creating or updating a configuration or submitting a one-off compile. Passing `false` is equivalent to omitting the field.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -H "Idempotency-Key: studio-compile-001" \
  -d '{"compile_name": "research-summary"}'
```

**Force a full compile for this run only**

```json
{
  "compile_name": "research-summary",
  "args": {
    "is_full_mode": true
  }
}
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "task_type": "compile",
    "status": "pending",
    "stage": "queued",
    "resource_id": "viking://resources/research-wiki"
  }
}
```

**Response fields**: Returns `202 Accepted` with the `TaskRecord` (`task_id` prefixed `cmp_`). Missing source directories fail pre-check with `404 NOT_FOUND` (`details.type="compile source directory"`).
**SDK**: Python `client.compile(from_uris=..., to=..., skill=..., compile_name=..., options=...)` · TypeScript `client.compile(input)` · Go `client.Compile(ctx, request)`

### Get Compile Configuration

`GET /api/v1/compile/config?compile_name={compile_name}` · Auth: `Any authenticated user`

Returns a saved Compile configuration's public inputs, schedule, and Unix-second creation/execution timestamps (private `args` fields and execution credentials are omitted).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `compile_name` | Query | string | Yes | `—` | Saved configuration name |

**Request**

```bash
curl "http://localhost:1933/api/v1/compile/config?compile_name=research-summary" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": "Organize evidence into a knowledge base.",
    "args": {},
    "auto_update": true,
    "update_schedule": {
      "frequency": "daily",
      "hour": 10,
      "minute": 0
    },
    "task_first_create_time": 1770000000.0,
    "last_run_time": 1770003600.0,
    "last_task_id": "cmp_0123456789abcdef",
    "last_task_status": "completed",
    "last_triggered_slot": null,
    "next_triggered_slot": "2026-08-02T10:00:00+00:00"
  }
}
```

**Response fields**: `task_first_create_time` is fixed on creation; `last_run_time` tracks the newest accepted run; `last_task_id` and `last_task_status` are the ID and status of that run (status values are `queued` / `running` / `committing` / `completed` / `failed` / `cancelled`; each is `null` before the first run or if missing from a legacy configuration); `last_triggered_slot` / `next_triggered_slot` give the previous and next scheduled trigger times in UTC (`next_triggered_slot` is `null` when disabled). Returns `404 NOT_FOUND` if absent.
**SDK**: HTTP only.

### Update Compile Configuration

`POST /api/v1/compile/config/update` · Auth: `Owner or saved executor`

Replaces mutable settings for an existing configuration without starting a run or resetting `task_first_create_time`, `last_run_time`, `last_task_id`, or `last_task_status`. Keeping `from`, `to`, and `skill` unchanged skips directory permission revalidation.

**Incremental baseline**

- Editing or switching Skills, changing `instruction`, or changing `args.model_name` preserves the incremental baseline.
- Changing the output directory `to` clears the incremental baseline, so the next run is a full compile. The new directory cannot be an ancestor or descendant of the previous directory.
- To reprocess all sources with the updated configuration, pass `args.is_full_mode=true` when running by name.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `compile_name` | Body | string | Yes | `—` | Existing configuration name |
| `from` | Body | string[] | Yes | `—` | 1–100 distinct source directory URIs |
| `skill` | Body | string | Yes | `—` | Skill directory or `SKILL.md` URI |
| `auto_update` | Body | boolean | Yes | `—` | Top-level automatic schedule toggle |
| `to` | Body | string \| null | No | Saved `to` | New output directory (`null`/omitted preserves saved `to`) |
| `instruction` | Body | string \| null | No | `null` | Replaces saved instructions |
| `args` | Body | object \| null | No | `null` | Runtime args (must not include `auto_update`/`update_schedule`; redacted private subtrees persist unless that subtree changes) |
| `update_schedule` | Body | object \| null | When re-enabling automatic updates | Saved schedule | Top-level schedule in UTC (`frequency`, `interval_hours` required for `hourly`, optional `weekday`, `hour`, `minute`) |
| `expected_revision` | Body | string \| null | No | `null` | Pass saved `revision` for optimistic concurrency control; returns `409` without modifying if execution inputs or scheduling settings changed (omitting skips the check) |
| `updated_by` | Body | string \| null | No | Caller `user_id` | Audit user ID (≤ 255 Unicode chars) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/compile/config/update \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "skill": "viking://agent/skills/llm-wiki",
    "auto_update": false
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": null,
    "args": {},
    "auto_update": false,
    "update_schedule": {
      "frequency": "daily",
      "hour": 10,
      "minute": 0
    },
    "task_first_create_time": 1770000000.0,
    "last_run_time": 1770003600.0,
    "last_task_id": "cmp_0123456789abcdef",
    "last_task_status": "completed",
    "last_triggered_slot": null,
    "next_triggered_slot": null
  }
}
```

**Response fields**: Updated public configuration object. Returns `403 PERMISSION_DENIED` if caller is neither owner nor saved executor.
**SDK**: HTTP only.

### List Compile Configurations

`GET /api/v1/compile/configs` · Auth: `Any authenticated user (scope=account requires ADMIN)`

Lists Compile configurations with cursor pagination. Page boundaries follow `compile_name` order; items within each page are sorted by `last_run_time` descending (`null` last).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `scope` | Query | string | No | `"user"` | `"user"` (caller's configs) or `"account"` (all account configs; `ADMIN` only) |
| `compile_name` | Query | string | No | `null` | Exact configuration name filter |
| `limit` | Query | integer | No | `20` | Max items per page (`1`–`100`) |
| `cursor` | Query | string | No | `null` | Opaque `next_cursor` from the previous page |

**Request**

```bash
curl "http://localhost:1933/api/v1/compile/configs?scope=user&limit=20" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "configs": [
      {
        "compile_name": "research-summary",
        "from": ["viking://resources/research"],
        "to": "viking://resources/research-wiki",
        "skill": "viking://agent/skills/llm-wiki",
        "instruction": null,
        "args": {},
        "auto_update": true,
        "update_schedule": {
          "frequency": "daily",
          "hour": 10,
          "minute": 0
        },
        "task_first_create_time": 1770000000.0,
        "last_run_time": 1770003600.0,
        "last_task_id": "cmp_0123456789abcdef",
        "last_task_status": "completed",
        "last_triggered_slot": null,
        "next_triggered_slot": "2026-08-02T10:00:00+00:00",
        "owner_user_id": "alice",
        "executor_user_id": "alice",
        "updated_by": "alice"
      }
    ],
    "next_cursor": null
  }
}
```

**Response fields**: `result.configs` (each item adds `owner_user_id`, `executor_user_id`, `updated_by`) and `result.next_cursor` (`null` at end).
**SDK**: HTTP only.

### List Compile Runs

`GET /api/v1/compile/runs?compile_name={compile_name}` · Auth: `Any authenticated user`

Lists frozen run records for a named configuration in the caller's user space, ordered newest-first by `created_at` and `task_id`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `compile_name` | Query | string | Yes | `—` | Saved configuration name |
| `limit` | Query | integer | No | `20` | Max runs per page (`1`–`100`) |
| `cursor` | Query | string | No | `null` | `next_cursor` (`task_id`) from the previous page |

**Request**

```bash
curl "http://localhost:1933/api/v1/compile/runs?compile_name=research-summary&limit=20" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "runs": [
      {
        "task_id": "cmp_0123456789abcdef",
        "actor": "alice",
        "status": "completed",
        "created_at": 1770003600.0,
        "started_at": 1770003602.0,
        "finished_at": 1770003660.0,
        "params": {
          "from": ["viking://resources/research"],
          "to": "viking://resources/research-wiki",
          "skill": "viking://agent/skills/llm-wiki"
        },
        "result": {
          "created": 4,
          "updated": 1,
          "deleted": 0
        },
        "error": null,
        "meta": {
          "trigger": "initial",
          "mode": "full",
          "base_snapshot": null,
          "start_snapshot": "snap_001",
          "finish_snapshot": "snap_002",
          "skill_snapshot_id": null,
          "model_id": "deepseek-v4-1-flash-261017",
          "token_usage": {
            "input_tokens": 12000,
            "output_tokens": 3000,
            "cache_read_input_tokens": 8000,
            "cache_creation_input_tokens": 2000
          }
        }
      }
    ],
    "next_cursor": null
  }
}
```

**Response fields**: `result.runs` (frozen run objects) and `result.next_cursor` (`null` at end). Returns an empty array if the configuration has no runs.
**SDK**: HTTP only.

### Get Compile Run

`GET /api/v1/compile/runs/{task_id}?compile_name={compile_name}` · Auth: `Any authenticated user`

Fetches one frozen Compile run record without exposing execution credentials or private checkpoints.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | `—` | Compile task ID matching `^cmp_[0-9a-f]+$` |
| `compile_name` | Query | string | Yes | `—` | Saved configuration name |

**Request**

```bash
curl "http://localhost:1933/api/v1/compile/runs/cmp_0123456789abcdef?compile_name=research-summary" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "actor": "alice",
    "status": "completed",
    "created_at": 1770003600.0,
    "started_at": 1770003602.0,
    "finished_at": 1770003660.0,
    "params": {
      "from": ["viking://resources/research"],
      "to": "viking://resources/research-wiki",
      "skill": "viking://agent/skills/llm-wiki"
    },
    "result": {
      "created": 0,
      "updated": 0,
      "deleted": 0,
      "completion_status": "noop"
    },
    "error": null,
    "meta": {
      "trigger": "scheduled",
      "mode": "incremental",
      "base_snapshot": "snap_002",
      "start_snapshot": "snap_002",
      "finish_snapshot": "snap_002",
      "skill_snapshot_id": null,
      "noop_reason": "no_changes"
    }
  }
}
```

**Response fields**: `meta.trigger` (`initial` / `manual` / `scheduled`), `meta.mode` (`full` / `incremental`), `base_snapshot`, `start_snapshot`, `finish_snapshot`, `skill_snapshot_id` (`null` for new runs because Compile does not snapshot Skills, with saved values retained for older runs), and optional `noop_reason` (`empty_sources` / `no_changes`, paired with `result.completion_status: "noop"`). Failures and cancellations roll back `to` to `start_snapshot` without advancing the baseline. Retention: Compile keeps runs from the last 15 days or the latest 15 full-success runs per `compile_name` (plus the latest incremental baseline and in-progress runs); 5-minute cleanup reclaims only unreferenced Compile-created snapshots (one-off tasks reclaim only snapshots they created; manual user snapshots are never removed). Returns `404 NOT_FOUND` if missing or expired.

**Model ID** When a run ends, the kernel saves the last nonempty model or endpoint ID reported by the Runtime in `meta.model_id`. Failed and cancelled runs can also include this field. Runs without a recorded ID omit it. The original `params.args` remain unchanged.

**Token usage**: The optional `meta.token_usage` object records cumulative counts for the run, including input tokens (`input_tokens`), output tokens (`output_tokens`), cache reads (`cache_read_input_tokens`), and cache writes (`cache_creation_input_tokens`). Failed or cancelled runs may also include usage. Older runs and runs without usage data may omit this object. Individual counts may be `0` when the model does not report them.

**SDK**: HTTP only.

### List Compile Run Outputs

`GET /api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` · Auth: `Any authenticated user`

Derives the caller-accessible output files added or modified by a Compile run from its frozen `start_snapshot` and `finish_snapshot`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | `—` | Compile task ID matching `^cmp_[0-9a-f]+$` |
| `compile_name` | Query | string | Yes | `—` | Saved configuration name |
| `limit` | Query | integer | No | `20` | Max outputs per page (`1`–`100`) |
| `cursor` | Query | string | No | `null` | `next_cursor` (last returned `uri`) from the previous page |

**Request**

```bash
curl "http://localhost:1933/api/v1/compile/runs/cmp_0123456789abcdef/outputs?compile_name=research-summary&limit=20" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "outputs": [
      {
        "uri": "viking://resources/research-wiki/overview.md",
        "snapshot_id": "snap_002",
        "latest_snapshot_id": "snap_002",
        "change_type": "added"
      }
    ],
    "next_cursor": null
  }
}
```

**Response fields**: Each item includes `uri`, `snapshot_id` (the run's `finish_snapshot`), `latest_snapshot_id` (file's latest commit at query time, or `null` if no history), and `change_type`. Returns `404 NOT_FOUND` if the run is absent.
**SDK**: HTTP only.

### Check Compile Capabilities

`GET /api/v1/compile/capabilities` · Auth: `Any authenticated user`

Checks whether a Compile Runtime endpoint is configured and submittable under the caller's authentication context, without probing backend health.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/api/v1/compile/capabilities \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "configured": true,
    "can_create": true,
    "reason_code": null
  }
}
```

**Response fields**: `configured` (`boolean`), `can_create` (`boolean`), and `reason_code` (`null`, `"NOT_CONFIGURED"`, or `"API_KEY_REQUIRED"`). Always returns `200 OK` even when unavailable.
**SDK**: HTTP only.

### Get Submission by Idempotency Key

`GET /api/v1/compile/submissions/{key}` · Auth: `Task owner`

Recovers an already-accepted Compile `TaskRecord` by the `Idempotency-Key` header previously sent to `POST /api/v1/compile`. Does not create a new task.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `key` | Path | string | Yes | `—` | Idempotency key (16–128 chars `[A-Za-z0-9:._-]`) |

**Request**

```bash
curl http://localhost:1933/api/v1/compile/submissions/studio-compile-001 \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "task_type": "compile",
    "status": "running",
    "stage": "compile: agent",
    "resource_id": "viking://resources/research-wiki"
  }
}
```

**Response fields**: Existing `TaskRecord` scoped to the task owner. Returns `404 NOT_FOUND` if absent or owned by another user, and `400 INVALID_ARGUMENT` / `422` if `{key}` is malformed.
**SDK**: HTTP only.

### Compute Compile Routing Embeddings

`POST /api/v1/compile/embeddings` · Auth: `Any authenticated user`

Embeds transient Compile routing texts using the caller's account embedder without indexing or retaining them. Sending an empty `texts` array returns only the active embedding model fingerprint.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `target_uri` | Body | string | Yes | `—` | Existing readable resource or Skill namespace URI (checked with normal ACL rules) |
| `texts` | Body | string[] | No | `[]` | Up to 32 non-blank texts (1–1,024 chars each) to embed |
| `expected_model` | Body | string \| null | No | `null` | Expected embedding model fingerprint; non-empty mismatch returns `400 INVALID_ARGUMENT` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/compile/embeddings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "target_uri": "viking://resources/research",
    "texts": ["distributed consensus overview"]
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "model": "text-embedding-3-large:1024",
    "vectors": [
      [0.012, -0.034, 0.056]
    ]
  }
}
```

**Response fields**: `result.model` (active account embedding fingerprint) and `result.vectors` (dense float arrays matching input order).
**SDK**: HTTP only.

## Retired Compile Proxy Routes

These three legacy `/bot/v1/compile*` routes remain mounted only to return `400 Bad Request` migration guidance. Migrate to `/api/v1/compile` and [Background Tasks](system-and-ops.md).

### Retired: Create Compile via Bot Proxy

`POST /bot/v1/compile` · Auth: `Any authenticated user`

Retired legacy route. Always rejects with `400 Bad Request` directing callers to `POST /api/v1/compile` and `GET /api/v1/tasks/{task_id}`.

**Parameters**: None.

**Request**

```bash
curl -X POST http://localhost:1933/bot/v1/compile \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "detail": "This endpoint is no longer supported. Use POST /api/v1/compile, then poll GET /api/v1/tasks/{task_id}."
}
```

**Response fields**: Always returns HTTP `400` with `detail`.
**SDK**: Deprecated (use `POST /api/v1/compile`).

### Retired: Get Compile Task via Bot Proxy

`GET /bot/v1/compile/{task_id}` · Auth: `Any authenticated user`

Retired legacy route. Always rejects with `400 Bad Request` directing callers to `GET /api/v1/tasks/{task_id}`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | `—` | Legacy task ID |

**Request**

```bash
curl http://localhost:1933/bot/v1/compile/cmp_0123456789abcdef \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "detail": "This endpoint is no longer supported. Poll GET /api/v1/tasks/{task_id} instead."
}
```

**Response fields**: Always returns HTTP `400` with `detail`.
**SDK**: Deprecated (use `GET /api/v1/tasks/{task_id}`).

### Retired: Cancel Compile Task via Bot Proxy

`POST /bot/v1/compile/{task_id}/cancel` · Auth: `Any authenticated user`

Retired legacy route. Always rejects with `400 Bad Request` directing callers to `POST /api/v1/tasks/{task_id}/cancel`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | `—` | Legacy task ID |

**Request**

```bash
curl -X POST http://localhost:1933/bot/v1/compile/cmp_0123456789abcdef/cancel \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "detail": "This endpoint is no longer supported. Use POST /api/v1/tasks/{task_id}/cancel instead."
}
```

**Response fields**: Always returns HTTP `400` with `detail`.
**SDK**: Deprecated (use `POST /api/v1/tasks/{task_id}/cancel`).

## Agent Runtime Execution Protocol

External HTTP endpoints implemented by the Agent Runtime service configured at `compile_api.base_url`. OpenViking invokes these routes with forwarded `X-API-Key`, `X-OpenViking-Account`, `X-OpenViking-User`, optional `X-OpenViking-Actor-Peer` / `X-Tt-Logid`, and optional `X-Gateway-Token` when `compile_api.gateway_token` is configured.

Creation requires HTTP `202` and a nonempty `session_id`. Status, cancellation, and archival require HTTP `200`. A successful status request can report a failed task. Read the `status` field to determine the outcome.

If creation or polling times out, returns an unexpected HTTP status or invalid response, or reports `failed`, the kernel stops polling and restores the target from its starting snapshot without advancing incremental progress. When a Compile task fails, both the Task and the run store the error code in `result.code`. On a user stop, the kernel attempts cancellation once for a known session and proceeds with local rollback even if Runtime returns `cancelling`.

### Create Runtime Task

`POST /runtime/v1/tasks` · Auth: `Forwarded X-API-Key + optional X-Gateway-Token`

Accepts a resolved Compile execution payload from OpenViking and returns `202 Accepted` with a Runtime `session_id`. Repeated requests with the same `Idempotency-Key` from the same user must return the same `session_id` without re-executing.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `Idempotency-Key` | Header | string | Yes | `—` | OpenViking `task_id` (e.g. `cmp_0123456789abcdef`) |
| `task_type` | Body | string | Yes | `—` | Must be `"compile"` |
| `payload` | Body | object | Yes | `—` | Resolved `from`, `to`, `skill`, optional `instruction`, Runtime `args`, and server-owned execution plan (never contains `compile_name` or schedule controls) |

**Request**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -H "Idempotency-Key: cmp_0123456789abcdef" \
  -d '{
    "task_type": "compile",
    "payload": {
      "from": ["viking://resources/research"],
      "to": "viking://resources/research-wiki",
      "skill": "viking://agent/skills/llm-wiki",
      "instruction": "Organize evidence into a knowledge base."
    }
  }'
```

**Response**

```json
{
  "session_id": "session-123"
}
```

**Response fields**: Returns `202 Accepted` with `session_id` (`string`). Unsupported `task_type` or invalid `payload` returns `4xx` without starting work.
**SDK**: Server-to-Runtime protocol (HTTP only).

### Get Runtime Task Status

`POST /runtime/v1/tasks/status` · Auth: `Forwarded X-API-Key + optional X-Gateway-Token`

Polled by OpenViking to retrieve the current execution status, stage, metadata, error, or result for a Runtime `session_id`. Must enforce task ownership.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Body | string | Yes | `—` | Runtime execution identifier returned by `POST /runtime/v1/tasks` |

**Request**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks/status" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-123"}'
```

**Response**

```json
{
  "status": "running",
  "stage": "compile: agent",
  "error": null,
  "meta": {},
  "result": null
}
```

**Response fields**: `status` (`pending` / `running` / `cancelling` / `completed` / `failed` / `cancelled`), `stage` (`string`), `error` (`null`, string, or `{"code": "...", "message": "..."}`), `meta` (`object`), and `result` (`object | null`). Optional [`meta.token_usage`](#get-compile-run) shows cumulative token counts. The Runtime can report the session’s model or endpoint ID in `meta.model_id`.
**SDK**: Server-to-Runtime protocol (HTTP only).

### Cancel Runtime Task

`POST /runtime/v1/tasks/cancel` · Auth: `Forwarded X-API-Key + optional X-Gateway-Token`

Requests cooperative cancellation of a Runtime execution session. May return `cancelling` until cleanup completes, then `cancelled`; repeated calls on terminal states return the current terminal status. Must enforce task ownership.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Body | string | Yes | `—` | Runtime execution identifier |

**Request**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks/cancel" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-123"}'
```

**Response**

```json
{
  "status": "cancelling",
  "stage": "cancelling",
  "error": null,
  "meta": {},
  "result": null
}
```

**Response fields**: Same status object schema as `POST /runtime/v1/tasks/status`.
**SDK**: Server-to-Runtime protocol (HTTP only).

### Archive Runtime Task

`POST /runtime/v1/tasks/archive` · Auth: `Forwarded X-API-Key + optional X-Gateway-Token`

OpenViking attempts to archive a known session before committing or rolling back local changes. Archival failures leave the task outcome unchanged.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Body | string | Yes | `—` | Runtime execution identifier |
| `args` | Body | object | No | `null` | Original task Runtime arguments |

**Request**

```bash
curl -X POST "$COMPILE_API_BASE_URL/runtime/v1/tasks/archive" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-123"}'
```

**Response**

```json
{}
```

**Response fields**: Returns `200 OK` with `{}` without modifying or deleting the task.
**SDK**: Server-to-Runtime protocol (HTTP only).

## Compile Agent Execution Protocol

When `bot.compile.agent_runner` is `http`, the compile Runtime sends each model-driven step to the agent runtime named by `bot.compile.agent_runner_url` instead of running the built-in agent loop. That service implements the three endpoints below: it receives one job and returns one result. The Runtime forwards the task's `X-API-Key`, `X-OpenViking-Account`, and `X-OpenViking-User`, plus optional `X-OpenViking-Actor-Peer` / `X-Tt-Logid`. Validation of the output, citation marker resolution and publication stay with the Runtime. When the Runtime must send extra headers to the OpenViking server, such as a credential a gateway requires, set them in `bot.ov_server.extra_headers`; they are added to every request it makes. When the agent runtime limits the length of one reply, lower `bot.compile.plan_batch_size`, the number of documents one page-planning request assigns; the default is 120.

### Create Agent Run

`POST /agent/v1/runs` · Auth: `Forwarded task identity`

Accepts one model-driven step and returns `202 Accepted` with a `run_id`. Repeated requests with the same `Idempotency-Key` must return the same `run_id` without running the job again.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `Idempotency-Key` | Header | string | Yes | `—` | Task ID, stage, worker, attempt and sequence number joined by colons |
| `task_id` | Body | string | Yes | `—` | Compile task ID |
| `stage` | Body | string | Yes | `—` | Stage name, such as `map` or `page_plan` |
| `worker` | Body | string | No | `null` | Worker name; a decision step has none |
| `attempt_id` | Body | string | No | `null` | Identifier of the worker's current attempt |
| `messages` | Body | array | Yes | `—` | The conversation so far, including earlier replies and corrections. It names no tool: the agent runtime teaches its agent how to read the inputs and deliver the output |
| `files` | Body | object | Yes | `—` | Read-only inputs staged before the run: relative path to content |
| `written` | Body | object | Yes | `{}` | Files written by earlier runs of the same job, supplied on a correction |
| `output` | Body | string | No | `null` | Directory the agent may write to; `null` when the result is the final reply. The agent may also write that reply to a file; the Runtime checks the reply and then the returned files |
| `max_iterations` | Body | integer | Yes | `—` | Turn limit |
| `reads` | Body | array | Yes | `[]` | URIs the agent may read on demand: the Skill and the target |
| `cite` | Body | object | No | `null` | Sources the output may cite with `[[sN]]` markers: number to `uri` and `label` |

**Request**

```bash
curl -X POST "$AGENT_RUNNER_URL/agent/v1/runs" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -H "Idempotency-Key: cmp_0123456789abcdef:map:map-5:a1:1" \
  -d '{
    "task_id": "cmp_0123456789abcdef",
    "stage": "map",
    "worker": "map-5",
    "attempt_id": "a1",
    "messages": [
      {"role": "system", "content": "Follow the Skill on the assigned materials..."},
      {"role": "user", "content": "Process assignment.json and write the requested Markdown files."}
    ],
    "files": {"assignment.json": "{\"pages\": [...]}", "inputs/shard.md": "## Source 1 of 3: ..."},
    "written": {},
    "output": "__compile_staging__/drafts/a1/output",
    "max_iterations": 70,
    "reads": ["viking://agent/skills/llm-wiki", "viking://resources/research-wiki"],
    "cite": {"1": {"uri": "viking://resources/research/a.md", "label": "A"}}
  }'
```

**Response**

```json
{
  "run_id": "run-123"
}
```

**Response fields**: Returns `202 Accepted` with `run_id` (`string`) for asynchronous runs, or `200 OK` with a terminal status body (the same shape as `POST /agent/v1/runs/status`) when a run completes synchronously without polling. A request the service cannot accept returns `4xx` without starting the run.
**SDK**: Runtime-to-agent-runtime protocol (HTTP only).

### Get Agent Run Status

`POST /agent/v1/runs/status`

The Runtime polls this endpoint until `status` is no longer `running`. When completed, `files` holds the files the agent wrote under `output` (relative path to content), and `usage` uses the counter names of the built-in loop (`prompt_tokens`, `completion_tokens`, `total_tokens`, `cache_read_input_tokens`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `run_id` | Body | string | Yes | `—` | Identifier returned when the run was created |

**Request**

```bash
curl -X POST "$AGENT_RUNNER_URL/agent/v1/runs/status" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"run_id": "run-123"}'
```

**Response**

```json
{
  "status": "completed",
  "text": "Wrote 3 pages.",
  "files": {"concept/cache.md": "# Cache\n\n..."},
  "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "total_tokens": 1500, "cache_read_input_tokens": 0},
  "error": null
}
```

**Response fields**: `status` is `running`, `completed`, `failed` or `cancelled`. When `failed`, `error` is `{"code": "...", "message": "..."}`. The Runtime treats both `failed` and `cancelled` as a failed step.
**SDK**: Runtime-to-agent-runtime protocol (HTTP only).

### Cancel Agent Run

`POST /agent/v1/runs/cancel`

Called on a best-effort basis when the compile task is cancelled. The request body and response fields are the same as for getting the status.

**Request**

```bash
curl -X POST "$AGENT_RUNNER_URL/agent/v1/runs/cancel" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"run_id": "run-123"}'
```

**SDK**: Runtime-to-agent-runtime protocol (HTTP only).

## VikingBot Proxy API

Mounted under `/bot/v1` when OpenViking Server starts with `--with-bot` (returns `503 Service Unavailable` when disabled; `502 Bad Gateway` if the local VikingBot Gateway is unreachable). Responses are forwarded directly from VikingBot without the `{status, result}` wrapper. Not wrapped by the Python/TypeScript/Go SDKs.

### Bot Health Check

`GET /bot/v1/health` · Auth: `None`

Checks whether the local VikingBot Gateway is enabled and reachable.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/bot/v1/health
```

**Response**

```json
{
  "status": "healthy",
  "version": "0.1.0",
  "timestamp": "2026-07-24T09:00:00"
}
```

**Response fields**: `status`, `version`, and `timestamp`. Returns `503` when `--with-bot` is disabled and `502` when VikingBot is unreachable.
**SDK**: HTTP only.

### Send Bot Chat Message

`POST /bot/v1/chat` · Auth: `Any authenticated user (forwardable API key)`

Sends text and/or images to VikingBot and waits up to 300s for the complete reply. OpenViking strips any client-supplied `openviking_connection` and injects the caller's authenticated connection.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `message` | Body | string | Conditional | `""` | User text (required when `images` is empty) |
| `images` | Body | array | Conditional | `[]` | Up to 4 OpenAI-style `{"type": "image_url", "image_url": {"url": "...", "detail"?: "auto"\|"low"\|"high"}}` parts (required when `message` is empty); HTTPS URL or inline Base64 JPEG/PNG/GIF/WebP ≤ 10 MiB (SVG and local paths rejected) |
| `session_id` | Body | string | No | Generated | Existing Bot session ID to continue |
| `context` | Body | array | No | `null` | Additional `{role, content}` messages |
| `need_reply` | Body | boolean | No | `true` | Whether VikingBot should generate a reply |
| `disabled_tools` | Body | string[] | No | `[]` | Tool names disabled for this request |
| `channel_id` | Body | string | No | `null` | Multi-channel routing identifier |

**Request**

```bash
curl -X POST http://localhost:1933/bot/v1/chat \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message": "Summarize my project progress", "session_id": "session-id"}'
```

**Response**

```json
{
  "session_id": "session-id",
  "response_id": "response-id",
  "message": "Here is the current project summary.",
  "events": null,
  "relevant_memories": null,
  "token_usage": {
    "prompt_tokens": 120,
    "completion_tokens": 42,
    "total_tokens": 162
  },
  "timestamp": "2026-07-24T09:00:00"
}
```

**Response fields**: `session_id`, `response_id`, `message`, optional `events` / `relevant_memories`, `token_usage`, and `timestamp`. Returns `401` if no forwardable API key is present, `503` if Bot is disabled.
**SDK**: HTTP only.

### Stream Bot Chat (SSE)

`POST /bot/v1/chat/stream` · Auth: `Any authenticated user (forwardable API key)`

Streams reasoning, tool calls/results, content deltas, and the final reply via Server-Sent Events (`Content-Type: text/event-stream`). Accepts the same request body as `POST /bot/v1/chat`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `message` | Body | string | Conditional | `""` | User text (required when `images` is empty) |
| `images` | Body | array | Conditional | `[]` | Up to 4 OpenAI-style `image_url` parts (required when `message` is empty) |
| `session_id` | Body | string | No | Generated | Existing Bot session ID to continue |
| `context` / `need_reply` / `disabled_tools` / `channel_id` | Body | mixed | No | Same as `/chat` | Optional chat controls |

**Request**

```bash
curl -N -X POST http://localhost:1933/bot/v1/chat/stream \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message": "Analyze the current knowledge base"}'
```

**Response**

```text
data: {"event":"reasoning_delta","data":"Inspecting knowledge base...","timestamp":"2026-07-24T09:00:00"}

data: {"event":"tool_call","tool_call_id":"call_1","data":"find(\"architecture\")","timestamp":"2026-07-24T09:00:01"}

data: {"event":"tool_result","tool_call_id":"call_1","data":"3 matches","timestamp":"2026-07-24T09:00:01"}

data: {"event":"content_delta","data":"The knowledge base contains","timestamp":"2026-07-24T09:00:02"}

data: {"event":"response","data":{"content":"The knowledge base contains 3 modules.","response_id":"response-id"},"timestamp":"2026-07-24T09:00:03"}
```

**Response fields**: Returns `200 OK` (`Content-Type: text/event-stream`, header `X-VikingBot-Session-ID`). Each `data: <json>` frame sets `event` to `reasoning`, `reasoning_delta`, `tool_call`, `tool_result`, `content_delta`, `iteration`, `response`, or `error`. On `tool_call` and `tool_result`, optional top-level `tool_call_id` carries VikingBot's tool call ID to pair calls with results within an `iteration` (IDs may repeat across iterations when falling back to tool index; `data` remains a string; the same contract applies to `/bot/v1/chat/channel/stream`).
**SDK**: HTTP only.

### Submit Bot Feedback

`POST /bot/v1/feedback` · Auth: `Any authenticated user (forwardable API key)`

Submits explicit thumbs-up, thumbs-down, or numeric rating feedback for an existing assistant `response_id`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Body | string | Yes | `—` | Session containing the target response |
| `response_id` | Body | string | Yes | `—` | Target assistant response ID |
| `feedback_type` | Body | string | Yes | `—` | `"thumb_up"`, `"thumb_down"`, or `"rating"` |
| `feedback_score` | Body | number | Conditional | `null` | Required when `feedback_type` is `"rating"` |
| `feedback_reason` | Body | string | No | `null` | Structured feedback reason label |
| `feedback_text` | Body | string | No | `null` | Free-form feedback text |
| `channel_id` | Body | string | No | `null` | Multi-channel routing identifier |

**Request**

```bash
curl -X POST http://localhost:1933/bot/v1/feedback \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "session-id", "response_id": "response-id", "feedback_type": "thumb_up"}'
```

**Response**

```json
{
  "accepted": true,
  "response_id": "response-id",
  "session_id": "session-id",
  "feedback_type": "thumb_up",
  "feedback_delay_sec": 8.42,
  "timestamp": "2026-07-24T09:00:08"
}
```

**Response fields**: `accepted`, `response_id`, `session_id`, `feedback_type`, `feedback_delay_sec`, and `timestamp`. Returns `404` when the target response is not found and `422` when `rating` omits `feedback_score`.
**SDK**: HTTP only.

### Interrupt Bot Session

`POST /bot/v1/sessions/{session_id}/interrupt` · Auth: `Any authenticated user`

Interrupts an active or queued VikingBot session, forwarding the caller's authenticated account, user, API key, and optional actor peer headers.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | `—` | Target Bot session ID |

**Request**

```bash
curl -X POST http://localhost:1933/bot/v1/sessions/session-id/interrupt \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "interrupted": true
}
```

**Response fields**: Forwarded directly from VikingBot (typically `{"interrupted": true}`).
**SDK**: HTTP only.

### Steer Bot Session

`POST /bot/v1/sessions/{session_id}/steer` · Auth: `Any authenticated user (forwardable API key)`

Appends additional user input to an active streaming VikingBot session. OpenViking strips any client-supplied `openviking_connection` and injects the caller's authenticated connection.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `session_id` | Path | string | Yes | `—` | Active streaming Bot session ID |
| `message` | Body | string | Yes | `—` | Additional user input to inject into the session |
| `openviking_connection` | Body | object | No | Stripped | Ignored if sent by the client; replaced by OpenViking |

**Request**

```bash
curl -X POST http://localhost:1933/bot/v1/sessions/session-id/steer \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"message": "Continue with the next step"}'
```

**Response**

```json
{
  "accepted": true
}
```

**Response fields**: Forwarded directly from VikingBot (typically `{"accepted": true}`).
**SDK**: HTTP only.

## Related Documentation

- [Context Compilation Guide](../../features/context-compilation.md)
- [VikingBot Guide](../../agents/vikingbot.md)
- [System, Tasks & Observability API](system-and-ops.md)
- [Skills API](skills.md)
- [HTTP API & SDK Conventions](overview.md)
