---
description: HTTP API reference for compiling and searching context rules (Beta).
status: beta
---

# Rules API (Beta)

HTTP and Python HTTP SDK contract for compiling mandatory user constraints into durable Rules and retrieving applicable active rules by task context. The [CLI](../cli/ov.md#ov-compile) supports rule compilation. The TypeScript and Go SDKs have no dedicated rule methods. All operations target the authenticated user's library at `viking://user/<user_id>/memories/rules/` and use the [standard response envelope](overview.md).

## Endpoints

| Method | Path | Status | Summary |
|---|---|---|---|
| `POST` | `/api/v1/compile` | `202 Accepted` | Submit rule instructions or text sources for background compilation |
| `POST` | `/api/v1/rules/search` | `200 OK` | Retrieve active rules applicable to the current task context |

## Rules

### Compile Rules

`POST /api/v1/compile` · Auth: `USER / ADMIN`

Queues an asynchronous compilation task (`202 Accepted`) that extracts mandatory constraints and plans rule mutations over the caller's `active` and `paused` rules. Requires a working Compiler model (defaults to server VLM; override via `rules.compiler`); ordinary session commits do not trigger compilation.

Set `to` to the current user's rules root (`viking://~/memories/rules` or `viking://user/<user_id>/memories/rules`). Omit `skill`, `args` and `compile_name`. Each accepted request creates a separate task. Sending `Idempotency-Key` returns HTTP 400 (`INVALID_ARGUMENT`) without creating a task.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `to` | Body | string | Yes | — | Current user's rules root, `viking://~/memories/rules` |
| `instruction` | Body | `string \| null` | Conditional | `null` | Rule text or explicit lifecycle instruction (≤ 64,000 chars; non-empty after trimming when `from` is empty) |
| `from` | Body | `array` | Conditional | `[]` | Up to 16 text-parseable sources (at least one of `instruction` or `from` required; multimodal media rejected; Python SDK accepts raw `viking://`, URL, or local paths in `options["sources"]`) |

Each HTTP `from[]` item uses one of three forms:
- Existing resource: `"viking://resources/standards"` or `{"resource_uri": "viking://resources/standards"}`
- New remote source: `{"path": "https://example.com/standards.md"}` (see [Resources API](resources.md))
- New local source: `{"temp_file_id": "upload-id", "source_name": "standards.md"}` (upload via `POST /api/v1/resources/temp_upload`; ZIP directories first)

Compiler-planned operations (no direct ID-based mutation or archived-rule restore API): `NEW`, `UPDATE`, `REPLACE` (archives old rule), `NOOP`, `UNCERTAIN`/`REJECT`, `PAUSE`, `RESTORE`, and `ARCHIVE` (must be authorized by `instruction`).

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"to":"viking://~/memories/rules","instruction":"Open-source repositories must include a complete project license text."}'
```

**Response** (`202 Accepted`)

```json
{
  "status": "ok",
  "result": {
    "task_id": "rule_compile_example",
    "task_type": "rule_compile",
    "status": "pending",
    "resource_id": "viking://user/alice/memories/rules",
    "stage": "queued",
    "result": null,
    "error": null
  }
}
```

Poll `GET /api/v1/tasks/{task_id}` ([System & Ops API](system-and-ops.md)) until `result.status` reaches `"completed"` (handling `"failed"` and `"cancelled"`), then wait for `write_result.task_id` (if present) before searching:

```json
{
  "status": "ok",
  "result": {
    "task_id": "rule_compile_example",
    "task_type": "rule_compile",
    "status": "completed",
    "result": {
      "rules_root": "viking://user/alice/memories/rules",
      "source_uris": [],
      "plan_reason": "Create the project license requirement.",
      "batch_count": 1,
      "operations": [
        {
          "operation": "NEW",
          "atomic_id": "project-license",
          "uri": "viking://user/alice/memories/rules/repository-license/project-license.md"
        }
      ],
      "written_uris": [
        "viking://user/alice/memories/rules/repository-license/abstract.md",
        "viking://user/alice/memories/rules/repository-license/project-license.md"
      ],
      "write_result": {"task_id": "write_example"}
    },
    "error": null
  }
}
```

**Response fields**: Initial response returns a background task (`task_id`, `task_type`, `status`, `resource_id`, `stage`). Completed `task.result` includes `rules_root`, `source_uris`, `plan_reason`, `batch_count`, `operations[]`, `written_uris[]`, `write_result`, and `corrections`. Rules accept only evidence that exactly matches the input. `corrections` reports every compiler call (`model_calls`; `attempts[]` with `batch`, `attempt`, `mode`, `seconds`, `response_chars`, `problems[]` of `index`/`rule`/`kind`, and `error_type` when a call returns no answer) and every applied quote correction (`corrected_quotes[]` with `batch`, `attempt`, `index`, `rule`, `field`, `original`, `used`). `mode` is `full` for a complete plan and `quotes` for a quote-only correction request. A failed task also includes `corrections` in `task.result`. Errors: `400 INVALID_ARGUMENT` (missing input, overlong text, unknown fields, multimodal media sources); background failures appear in `task.error` with code `RULE_COMPILE_FAILED`.
**SDK**: Python `client.rule_compile(instruction=..., options={"sources": ...})` · TypeScript N/A · Go N/A

### Search Rules

`POST /api/v1/rules/search` · Auth: `USER / ADMIN`

Semantically recalls Scenarios, filters unrelated situations, and returns matching active Rules with full constraint text (`200 OK`). Call as the same user after compilation and index tasks complete; public requests do not accept `limit`, `scenario_limit`, or `target_uri`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_context` | Body | `string` | Yes | — | Non-empty task goal, object, planned actions, and known facts (≤ 64,000 chars) |
| `rule_probability_threshold` | Body | `number` | No | `0.65` | Inclusive `[0, 1]` score cutoff (pass via `options` in Python SDK) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/rules/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"task_context":"License review: README declares open source; next, inspect LICENSE text.","rule_probability_threshold":0.65}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "rules": [],
    "scenarios": [],
    "rendered": "# Applicable OpenViking Rules\n...\nMatched 0 active Rule(s).",
    "scenario_selection": null,
    "delivery": {"complete": true, "rule_count": 0, "rendered_chars": 730}
  }
}
```

**Response fields**: `rules[]` (`atomic_id`, `revision`, `scenario_id`, `probability`, `uri`, full stored Markdown `content`), `scenarios[]` (Scenario IDs passed to rule loading), `rendered` (application protocol and complete rule blocks, present even with zero matches), `delivery` (`complete`, `rule_count`, `rendered_chars`; `complete: true` means no truncation, not full-library recall), `scenario_selection` (`object | null`), and optional `judge` (`"jev_noul"` or `"pass"`) / `warning` (when Jev is unconfigured or fails, candidates pass through with `probability: 1.0` and `warning`). Empty results are not a compliance verdict; handle request/read errors explicitly rather than treating them as an empty rule set. Errors: `400 INVALID_ARGUMENT` (blank/overlong context, out-of-range threshold, unknown fields).
**SDK**: Python `client.rule_search(task_context, options={"rule_probability_threshold": ...})` · TypeScript N/A · Go N/A

## Related Documentation

- [Rules Guide (Beta)](../../features/rules.md)
- [System, Tasks & Observability API](system-and-ops.md)
- [Server Configuration](../config/server.md)
- [HTTP API & SDK Conventions](overview.md)
