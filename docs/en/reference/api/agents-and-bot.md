---
description: HTTP API reference for Context Compilation, Agent Runtime protocol, and VikingBot proxy endpoints.
---

# Agent Runtime & VikingBot API

HTTP and SDK contract for OpenViking Context Compilation (`/api/v1/compile/*`), the external Agent Runtime execution protocol (`/runtime/v1/*`), and the VikingBot proxy (`/bot/v1/*`). See [HTTP API & SDK Conventions](overview.md) for authentication and standard response envelopes.

## Compile API

OpenViking manages Compile configurations, snapshots, recovery, and task lifecycles; the configured Agent Runtime executes resolved plans.

- **Naming**: `compile_name` allows Han characters, ASCII letters, digits, `_`, and `-` (case-sensitive, unique per `(account, user)`, cannot start with `-`, ≤ 64 chars ASCII-only / ≤ 32 chars with Han; spaces normalize to `_`; immutable). Accepted runs return a `cmp_`-prefixed `task_id`.
- **Directory rules**: Ordinary Compile requires each `from` (1–100 distinct dirs) to be disjoint from `to` (neither ancestor nor descendant), rejects `compile_target=true` on any strict ancestor/descendant of `to` (reusing `to` itself is allowed), and forbids `viking://user/{user_id}/memories/experiences` or its descendants as `to`. Independent `skill="memory"` mode (no `from`) bypasses these constraints.

### Endpoint Summary

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/v1/compile/create` | Create a named Compile configuration (and optional schedule) |
| POST | `/api/v1/compile` | Trigger a named run (`compile_name`) or deprecated one-off full run (`202 Accepted`) |
| GET | `/api/v1/compile/config?compile_name={compile_name}` | Get saved configuration, schedule, and timestamps |
| POST | `/api/v1/compile/config/update` | Replace saved configuration by body `compile_name` |
| GET | `/api/v1/compile/configs` | List configurations (`?scope=user\|account&compile_name=&limit=&cursor=`) |
| GET | `/api/v1/compile/runs?compile_name={compile_name}` | List frozen runs newest-first (`&limit=&cursor=`) |
| GET | `/api/v1/compile/runs/{task_id}?compile_name={compile_name}` | Get one frozen run record |
| GET | `/api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` | List changed output files derived from run snapshots (`&limit=&cursor=`) |
| GET | `/api/v1/compile/capabilities` | Check whether Compile is configured and submittable for current auth context |
| GET | `/api/v1/compile/submissions/{key}` | Recover an accepted task by `Idempotency-Key` (16–128 chars `[A-Za-z0-9:._-]`) |
| POST | `/api/v1/compile/embeddings` | Embed transient routing texts without indexing (`target_uri`, `texts`, `expected_model`) |

> **Retired legacy routes**: `POST /bot/v1/compile`, `GET /bot/v1/compile/{task_id}`, and `POST /bot/v1/compile/{task_id}/cancel` return migration guidance only. Use `/api/v1/compile` and `/api/v1/tasks/{task_id}` (see [System, Tasks & Observability API](system-and-ops.md)).

### Create & Execute

**`POST /api/v1/compile/create` request body** (returns `200 OK` `{"status":"ok","result":{"compile_name":"..."}}` without starting a run)

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `compile_name` | string | Yes | Unique config name (normalized name returned; duplicates return conflict) |
| `from` | string[] | Yes | 1–100 distinct source directory URIs |
| `to` | string | Yes | Writable output directory URI disjoint from `from` |
| `skill` | string | Yes | Readable Skill directory or `SKILL.md` URI |
| `instruction` | string\|null | No | Extra instructions (`null` uses Skill default) |
| `args` | object | No | Runtime args; `owner_user_id` is GLOBAL-only (`403` for users); `auto_update` / `update_schedule` (`daily` or `weekly`, `Asia/Shanghai`, optional `weekday` 1–7, `hour` 0–23, `minute` 0–59) require `compile_api.scheduler_enabled=true` and Redis CacheRuntime |

**`POST /api/v1/compile`** accepts either `{"compile_name":"...", "args"?: {"session-id"?: string, "loop_turn"?: int}}` (recommended) or the deprecated full-input one-off body (`from`, `to`, `skill`, optional `instruction`/`args`; returns `Deprecation` & `Link` headers and never modifies saved configs). Rejects schedule controls and internal plan keys (`mode`, `last_compile_time`, `changes`, `operation_id`). Supports `Idempotency-Key` header for safe retries (`409` on parameter mismatch). Missing source directories return `404 NOT_FOUND` (`details.type="compile source directory"`). In VikingBot Simple mode, positive `args.loop_turn` sets max rounds to `max(150, loop_turn)` (ignored in Complex mode); `args["session-id"]` continues an existing local conversation.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/compile/create \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"compile_name":"research-summary","from":["viking://resources/research"],"to":"viking://resources/research-wiki","skill":"viking://agent/skills/llm-wiki","args":{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10,"minute":0}}}'

curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -H "Idempotency-Key: studio-compile-001" \
  -d '{"compile_name":"research-summary"}'
```

**Python SDK**

```python
created = client.create_compile_task(
    ["viking://resources/research"], "viking://resources/research-wiki",
    "viking://agent/skills/llm-wiki", compile_name="research-summary",
)
task = client.compile(compile_name=created["compile_name"])
```

**TypeScript SDK**

```typescript
const created = await client.createCompileTask({
  compile_name: "research-summary",
  from: ["viking://resources/research"],
  to: "viking://resources/research-wiki",
  skill: "viking://agent/skills/llm-wiki",
});
const task = await client.compile({ compile_name: created.compile_name });
```

**Go SDK**

```go
created, err := client.CreateCompileTask(ctx, "research-summary", openviking.CompileInput{
    FromURIs: []string{"viking://resources/research"}, To: "viking://resources/research-wiki", Skill: "viking://agent/skills/llm-wiki",
})
task, err := client.Compile(ctx, openviking.CompileRequest{CompileName: created["compile_name"].(string)})
```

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

### Configuration, Runs & Utilities

- **Update (`POST /api/v1/compile/config/update`)**: Owner or saved executor only. Requires `compile_name`, `from`, `skill`, and top-level `auto_update`; optional `to` (changing `to` clears the incremental baseline; new `to` cannot overlap old `to`), `instruction`, `args` (do not place schedule fields here; redacted private fields persist unless their subtree changes), top-level `update_schedule`, and `updated_by` (≤ 255 chars).
- **Pagination & run records**: List endpoints accept `limit` (`1`–`100`, default `20`) and `cursor` (`next_cursor` is `null` at end). `configs` defaults to `scope=user` (account admins may pass `scope=account`). Frozen run records contain `task_id`, `actor`, `status`, timestamps (`created_at`, `started_at`, `finished_at`), `params`, `result` (`created`, `updated`, `deleted`, optional `completion_status: "noop"`), `error`, and `meta` (`trigger`: `initial|manual|scheduled`, `mode`: `full|incremental`, `base_snapshot`, `start_snapshot`, `finish_snapshot`, `skill_snapshot_id`, optional `noop_reason`: `empty_sources|no_changes`). Output items expose `uri`, `snapshot_id`, `latest_snapshot_id`, and `change_type`. Failures and cancellations roll back `to` to `start_snapshot` without advancing the baseline.
- **Capabilities (`GET /api/v1/compile/capabilities`)**: Returns `200 OK` without probing backend health:

```json
{
  "status": "ok",
  "result": {"configured": true, "can_create": true, "reason_code": null}
}
```

  `reason_code` is `null`, `"NOT_CONFIGURED"`, or `"API_KEY_REQUIRED"`.
- **Submissions (`GET /api/v1/compile/submissions/{key}`)**: Scoped to the task owner; returns the existing `TaskRecord` (`404` if absent/other user, `400 INVALID_ARGUMENT` if malformed).
- **Routing embeddings (`POST /api/v1/compile/embeddings`)**: Body `{"target_uri": string, "texts"?: string[] (≤ 32 items, 1–1024 chars), "expected_model"?: string}`; returns `{"status":"ok","result":{"model":"...","vectors":[...]}}`.

## Agent Runtime Protocol

Endpoints implemented by the external execution service at `compile_api.base_url` (called by OpenViking with forwarded `X-API-Key` and optional `X-Gateway-Token`):

| Endpoint | Request / Headers | Response |
|----------|-------------------|----------|
| `POST /runtime/v1/tasks` | Header `Idempotency-Key: <OV task_id>`; body `{"task_type":"compile","payload":{...}}` | `202 Accepted` `{"session_id":"session-123"}` (idempotent per user + key) |
| `POST /runtime/v1/tasks/status` | `{"session_id":"session-123"}` | `200 OK` `{"status":"running","stage":"...","error":null,"meta":{},"result":null}` |
| `POST /runtime/v1/tasks/cancel` | `{"session_id":"session-123"}` | `200 OK` status object (`cancelling` → `cancelled`; idempotent on terminal states) |
| `POST /runtime/v1/tasks/archive` | `{"session_id":"session-123","args"?:{...}}` | `200 OK` `{}` (best-effort no-op called on terminal state) |

## VikingBot Proxy API

Available under `/bot/v1` when OpenViking Server runs with `--with-bot` (returns `503` when disabled). Not wrapped by the standard Python/TypeScript/Go SDKs.

### Endpoint Summary

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/bot/v1/health` | Check Bot Gateway availability (`status`, `version`, `timestamp`) |
| POST | `/bot/v1/chat` | Send text and/or images and wait for the complete reply |
| POST | `/bot/v1/chat/stream` | Stream reasoning, tool events, content deltas, and final reply via SSE |
| POST | `/bot/v1/feedback` | Submit explicit user feedback for an assistant `response_id` |
| POST | `/bot/v1/sessions/{session_id}/interrupt` | Interrupt an active or queued Bot session |
| POST | `/bot/v1/sessions/{session_id}/steer` | Append user input (`{"message":"..."}`) to an active streaming session |

### Chat & Streaming (`POST /bot/v1/chat`, `POST /bot/v1/chat/stream`)

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `message` | string | Conditional | `""` | User text (required when `images` is empty) |
| `images` | array | Conditional | `[]` | Up to 4 OpenAI-style `image_url` parts (required when `message` is empty); HTTPS URL or Base64 JPEG/PNG/GIF/WebP ≤ 10 MiB (no SVG or local paths; optional `detail`: `auto\|low\|high`) |
| `session_id` | string | No | Generated | Existing session ID to continue |
| `context` | array | No | `null` | Additional `{role, content}` messages |
| `need_reply` | boolean | No | `true` | Whether Bot should generate a reply |
| `disabled_tools` | string[] | No | `[]` | Tool names disabled for this request |
| `channel_id` | string | No | `null` | Multi-channel routing identifier |

`POST /bot/v1/chat` returns `200 OK` JSON:

```json
{
  "session_id": "session-id",
  "response_id": "response-id",
  "message": "Here is the current project summary...",
  "events": null,
  "relevant_memories": null,
  "token_usage": {"prompt_tokens": 120, "completion_tokens": 42, "total_tokens": 162},
  "timestamp": "2026-07-24T09:00:00"
}
```

`POST /bot/v1/chat/stream` returns `200 OK` with `Content-Type: text/event-stream` and response header `X-VikingBot-Session-ID`. Each frame is `data: <json>` where `event` is `reasoning`, `reasoning_delta`, `tool_call`, `tool_result`, `content_delta`, `iteration`, or `response`. On `tool_call` and `tool_result`, optional top-level `tool_call_id` carries VikingBot's tool call ID to pair calls and results within an `iteration` (IDs may repeat across iterations when falling back to tool index; `data` remains a string; same contract on `/bot/v1/chat/channel/stream`).

**HTTP API**

```bash
curl -N -X POST http://localhost:1933/bot/v1/chat/stream \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"message":"Analyze the current knowledge base"}'
```

```text
data: {"event":"reasoning_delta","data":"Inspecting knowledge base...","timestamp":"2026-07-24T09:00:00"}
data: {"event":"tool_call","tool_call_id":"call_1","data":"find(\"architecture\")","timestamp":"2026-07-24T09:00:01"}
data: {"event":"tool_result","tool_call_id":"call_1","data":"3 matches","timestamp":"2026-07-24T09:00:01"}
data: {"event":"content_delta","data":"The knowledge base contains","timestamp":"2026-07-24T09:00:02"}
data: {"event":"response","data":{"content":"The knowledge base contains...","response_id":"response-id"},"timestamp":"2026-07-24T09:00:03"}
```

### Feedback & Session Control

- **`POST /bot/v1/feedback`**: Body requires `session_id`, `response_id`, `feedback_type` (`thumb_up`, `thumb_down`, or `rating`), plus `feedback_score` when `feedback_type="rating"`, and optional `feedback_reason`, `feedback_text`, `channel_id`. Returns `200 OK` (`accepted`, `response_id`, `session_id`, `feedback_type`, `feedback_delay_sec`, `timestamp`); missing target returns `404`.
- **`POST /bot/v1/sessions/{session_id}/interrupt`**: Forwards authenticated identity; returns Bot response (e.g. `{"interrupted": true}`).
- **`POST /bot/v1/sessions/{session_id}/steer`**: Body `{"message": "..."}` (server strips client-supplied `openviking_connection` and injects authenticated connection); returns Bot response (e.g. `{"accepted": true}`).

**HTTP API**

```bash
curl -X POST http://localhost:1933/bot/v1/feedback \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id":"session-id","response_id":"response-id","feedback_type":"thumb_up"}'

curl -X POST http://localhost:1933/bot/v1/sessions/session-id/steer \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"message":"Continue with the next step"}'
```

## Related Documentation

- [Context Compilation Guide](../../guides/features/context-compilation.md)
- [VikingBot Guide](../../guides/vikingbot.md)
- [System, Tasks & Observability API](system-and-ops.md)
- [Skills API](skills.md)
- [HTTP API & SDK Conventions](overview.md)
