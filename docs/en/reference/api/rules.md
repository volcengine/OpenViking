---
description: HTTP API reference for compiling and searching context rules (Beta).
status: beta
---

# Rules API (Beta)

HTTP and Python HTTP SDK contract for compiling mandatory user constraints into durable Rules and retrieving applicable active rules by task context. No dedicated CLI, TypeScript SDK, or Go SDK methods exist yet. Operations target the authenticated user's library at `viking://user/<user_id>/memories/rules/` and use the [standard response envelope](overview.md).

## Endpoint Summary

| Method | Path | Status | Purpose |
|--------|------|--------|---------|
| POST | `/api/v1/rules/compile` | `202 Accepted` | Submit instructions or sources for background rule compilation |
| POST | `/api/v1/rules/search` | `200 OK` | Retrieve active rules applicable to the current task context |

## POST /api/v1/rules/compile

Submits rule text or source material for background compilation. Requires a working Compiler model (defaults to server VLM; override via `rules.compiler`). Ordinary session commits do not trigger compilation.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `instruction` | string | Conditional | `null` | Rule text or explicit lifecycle instruction (≤ 64,000 chars; non-empty after trimming when `sources` is empty) |
| `sources` | array | Conditional | `[]` | Up to 16 sources (at least one of `instruction` or `sources` required; Python SDK uses `options["sources"]`) |

Each HTTP source item uses one of three forms (Python SDK also accepts raw `viking://`, URL, or local file/directory strings):

- Existing resource: `{"resource_uri": "viking://resources/standards"}`
- New remote source: `{"path": "https://example.com/standards.md"}` (see [Resources API](resources.md))
- New local source: `{"temp_file_id": "upload-id", "source_name": "standards.md"}` (ZIP directories before upload)

The Compiler plans mutations over `active` and `paused` rules (no direct ID-based mutation or archived-rule restore API): `NEW`, `UPDATE`, `REPLACE` (archives old rule), `NOOP`, `UNCERTAIN`/`REJECT`, `PAUSE`, `RESTORE`, and `ARCHIVE` (must be authorized by `instruction`).

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/rules/compile \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"instruction":"Open-source repositories must include a complete project license text."}'
```

**Python SDK (HTTP)**

```python
submitted = client.rule_compile(
    instruction="Open-source repositories must include a complete project license text.",
)
while True:
    task = client.get_task(submitted["task_id"])
    if task["status"] in {"completed", "failed", "cancelled"}:
        break
    time.sleep(2)
```

**Response (`202 Accepted` → poll `/api/v1/tasks/{task_id}`)**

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
      "operations": [{"operation": "NEW", "atomic_id": "project-license", "uri": "viking://user/alice/memories/rules/repository-license/project-license.md"}],
      "written_uris": ["viking://user/alice/memories/rules/repository-license/abstract.md", "viking://user/alice/memories/rules/repository-license/project-license.md"],
      "write_result": {"task_id": "write_example"}
    },
    "error": null
  }
}
```

Poll the [Background Tasks API](system-and-ops.md) until `completed`, then wait for `write_result.task_id` (if present) before searching. Invalid schemas/lengths return HTTP `422`; background compilation errors appear in `task.error` with code `RULE_COMPILE_FAILED`.

## POST /api/v1/rules/search

Recalls Scenarios semantically, filters unrelated situations, and returns matching active Rules with full constraint text. Call as the same user after compilation and indexing complete. Public requests do not accept `limit`, `scenario_limit`, or `target_uri`.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `task_context` | string | Yes | — | Non-empty goal, object, planned actions, and known facts (≤ 64,000 chars) |
| `rule_probability_threshold` | number | No | `0.65` | Inclusive `[0, 1]` score cutoff (pass via `options` in Python SDK) |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/rules/search \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"task_context":"License review: README declares open source; inspect LICENSE text.","rule_probability_threshold":0.65}'
```

**Python SDK (HTTP)**

```python
result = client.rule_search(
    task_context="License review: README declares open source; inspect LICENSE text.",
    options={"rule_probability_threshold": 0.65},
)
```

**Response fields (`200 OK`)**

| Field | Type | Description |
|-------|------|-------------|
| `rules` | array | Matched rules: `atomic_id`, `revision`, `scenario_id`, `probability`, `uri`, and full stored Markdown `content` |
| `scenarios` | array | Scenario IDs passed to rule loading |
| `rendered` | string | Application protocol and rule blocks for the Agent (present even with zero matches) |
| `delivery` | object | `{complete, rule_count, rendered_chars}`; `complete: true` means no truncation, not full-library recall |
| `scenario_selection` | object\|null | Scenario filtering metadata and warnings |
| `judge` / `warning` | string | Optional; `jev_noul` or `pass` (when Jev is unconfigured or fails, candidates pass through with `probability: 1.0` and `warning`) |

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

Empty results are not a compliance verdict. Blank/overlong context, out-of-range thresholds, or unknown fields return HTTP `422`. Handle read/request errors explicitly rather than treating them as an empty rule set.

## Related Documentation

- [Rules Guide (Beta)](../../guides/features/rules.md)
- [System, Tasks & Observability API](system-and-ops.md)
- [Server Configuration](../config/server.md)
- [HTTP API & SDK Conventions](overview.md)
