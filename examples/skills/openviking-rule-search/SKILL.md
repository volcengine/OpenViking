---
name: openviking-rule-search
description: Find active OpenViking Rules that apply to a planned action or response. Use when checking a task against stored policies or constraints.
metadata:
  vikingbot:
    always: true
---

# OpenViking Rule Search

Describe the goal, object, planned action, known facts and material unknowns in
`task_context`. Include facts that could trigger a Rule or an exception.

## Retrieve applicable Rules

Use one connection already authorized for the intended OpenViking instance and user.
Keep credentials out of commands, logs and chat.

- **Python SDK** — use `client.rule_search(task_context=task_context)` on an
  initialized `SyncHTTPClient`. For a new client, call `client.initialize()` first
  and `client.close()` when done. With `AsyncHTTPClient`, await these calls.
- **HTTP** — use the host's authenticated client to send
  `POST /api/v1/rules/search` with the task context in the JSON body.
  Use the response's `result` field.

  ```json
  {"task_context":"Delete a generated report. The owner has not confirmed deletion."}
  ```

If no authorized connection is available or the request fails, report that the
check could not be completed. Never substitute general search or assume no Rules apply.

## Apply the result

- Read `rendered` and check any `warning` in the result. An empty `rules` list
  means no active Rule matched this search.
- If delivery is incomplete or output is truncated, read the missing Rules by URI
  or inspect the saved result in sections. Pause the action if the check remains incomplete.
- Evaluate each Rule's `applies_when` and `exception` against known facts. A match
  does not establish missing facts. Follow all applicable constraints.
- Refresh the search when material facts change or earlier results leave the context.
