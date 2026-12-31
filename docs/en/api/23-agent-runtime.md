# Agent Runtime API

OpenViking owns Compile configuration, task submission, snapshots and recovery. The configured Agent Runtime executes the resolved request; the bundled VikingBot implements this protocol for local deployments.

## Compile configuration and execution

A caller-provided `compile_name` identifies saved configuration and its successful incremental baseline. Names contain Han characters, ASCII letters, digits, underscores, or hyphens, are case-sensitive, and are unique for each user within an account. Spaces and full-width spaces are converted to underscores; other whitespace such as newlines and tabs is rejected. ASCII-only names allow up to 64 characters. A name containing any Han character allows up to 32 characters in total. The first character cannot be a hyphen. Different users or accounts can use the same name. A `task_id` identifies one accepted execution and uses the `cmp_` prefix. Multiple configurations can share the same `to`; each configuration keeps its own history and baseline.

Ordinary Compile validates normalized directory URIs when creating or updating configuration and when submitting a new manual or scheduled execution:

- Each `from` must differ from `to`; neither can be an ancestor or descendant of the other.
- A directory tagged `compile_target=true` at any strict ancestor or descendant of `to` causes rejection. The tag on `to` itself permits reuse.
- `to` cannot be `viking://user/{user_id}/memories/experiences` or any of its descendants. The `~/` alias and trailing slashes do not bypass this restriction; similar names such as `experiences2` are not rejected by this rule.

Compile can also reject nested targets while target tagging is pending. Requests for the same target are allowed, and their executions run in sequence. The independent `skill="memory"` consolidation mode without `from` does not use these directory constraints or target tags.

### Create configuration

```http
POST /api/v1/compile/create
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `compile_name` | string | Yes | Caller-selected configuration name; spaces become underscores and the normalized name is returned |
| `from` | string[] | Yes | 1 to 100 distinct source directories, counted after URI resolution |
| `to` | string | Yes | Output directory, writable by the caller and disjoint from the sources |
| `skill` | string | Yes | Readable Skill directory or its `SKILL.md` URI |
| `instruction` | string | No | Additional instructions; null uses the Skill's default behavior |
| `args` | object | No | Runtime arguments. `owner_user_id` is GLOBAL-only; `auto_update` / `update_schedule` are scheduling controls |

```bash
curl -X POST http://localhost:1933/api/v1/compile/create \
  -H 'Content-Type: application/json' -H 'X-API-Key: your-key' \
  -d '{
    "compile_name": "research-summary",
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/llm-wiki",
    "instruction": "Organize the evidence into a knowledge base.",
    "args": {
      "auto_update": true,
      "update_schedule": {"frequency": "daily", "hour": 10, "minute": 0}
    }
  }'
```

The response is `200 OK`:

```json
{"status":"ok","result":{"compile_name":"research-summary"}}
```

Missing or invalid `compile_name` is rejected; the server never generates a fallback name. Duplicate names, including concurrent creation attempts by the same user within one account, return a conflict without replacing configuration or its baseline. Different users can create configurations with the same name. Configuration names cannot be changed.

`args.owner_user_id` selects the owner within the current account and defaults to the authenticated user. It is accepted only for GLOBAL callers; ordinary users must omit it and receive `403` otherwise. Creation, updates, named execution, and one-off execution use this parameter; for a one-off run it selects the task owner. It has no effect on file permissions or the Runtime credentials used for the run, and it is excluded from saved Runtime arguments. A delegated one-off task is visible to and cancellable by its owner, not the submitting caller. `args.owner_id` does not select a configuration owner.

Creation validates inputs and permissions and creates `to` if needed. It does not wait for the target tag to become searchable. Creating a configuration does not start Compile or create a run.

Scheduling controls are stored separately from Runtime arguments. A non-null schedule enables updates unless `auto_update=false` is explicit. A schedule requires `frequency` (`daily`, `weekly`, or `hourly`) and uses UTC for both the time and day of the week.

For `hourly`, set `interval_hours` to 1–23. If omitted, `minute` is assigned a fixed random value from 0 to 59. Execution starts at the next matching minute and follows the configured interval. If the previous scheduled task is still active, the scheduler skips the current slot.

For daily and weekly schedules with only the frequency, the server assigns a fixed time between 00:00 and 03:59 UTC. Weekly schedules also get a fixed `weekday` (1=Monday through 7=Sunday) when omitted. Supplying only `hour` (0–23) assigns a fixed minute within that hour, so `hour: 10` runs between 10:00 and 10:59. Supplying only `minute` (0–59) sets the hour to zero. Read the configuration's `update_schedule` to see the assigned values.

Scheduled execution requires `compile_api.scheduler_enabled=true` and a Redis
CacheRuntime selected by `expiry.cache.instance`. Credentials are encrypted and
revalidated, including current group permissions, at each trigger. Disabled or
unavailable scheduling returns an error; creation never submits an execution
as a fallback. A disabled schedule has `next_triggered_slot: null`.

**Upgrade note**: When upgrading from Beijing time (UTC+8) to UTC, the server automatically converts active daily and weekly schedules to preserve their trigger times. Hourly intervals are unchanged. For schedules paused before the upgrade, the server cannot determine the original time zone. To resume, convert the schedule to UTC and explicitly submit `update_schedule`. For weekly schedules, adjust `weekday` if the conversion crosses midnight. Resubmitting the old schedule unchanged delays execution by eight hours.

### Execute Compile

```http
POST /api/v1/compile
```

This endpoint accepts exactly one of these request shapes:

```json
{"compile_name":"research-summary"}
```

```json
{
  "from":["viking://resources/research"],
  "to":"viking://resources/research-wiki",
  "skill":"viking://agent/skills/llm-wiki",
  "instruction":"Organize the evidence into a knowledge base.",
  "args":{}
}
```

Passing `compile_name` when executing Compile reuses the configuration's saved `from`, `to`, `skill`, and `instruction`. Optional `args` can set `session-id`, `loop_turn`, and `is_full_mode` for that run. `owner_user_id` selects the configuration owner but is accepted only for GLOBAL callers.

Use `args.is_full_mode` only when running a saved configuration by name. The API returns `400 INVALID_ARGUMENT` for non-boolean values (including `null`) or if you supply this field when creating or updating a configuration or submitting a one-off compile. Passing `false` is equivalent to omitting the field.

**Force a full compile for this run only**

```json
{
  "compile_name": "research-summary",
  "args": {
    "is_full_mode": true
  }
}
```

Submitting `from`, `to`, and a Skill URI directly is deprecated. Accepted requests include the deprecation date and migration guide in the `Deprecation` and `Link` response headers. Send the inputs and a `compile_name` to `POST /api/v1/compile/create` once, then use `compile_name` to start each run via `POST /api/v1/compile`.

A full-input request always performs a one-off full compile, even if saved configurations use the same target. It does not change saved configurations or add to their run history. `skill="memory"` remains an independent in-place consolidation mode without `from`; it cannot be saved or scheduled through the creation endpoint.

Both ordinary execution forms validate the target and create its directory if needed. Acceptance does not mean the target tag is searchable. Tagging runs separately, and a tagging failure does not fail Compile.

Scheduling controls are rejected by the execution endpoint. `args.mode`, `last_compile_time`, `changes`, and `operation_id` are not public execution controls. OpenViking owns the execution plan.

In VikingBot Simple mode, a positive JSON integer in `args.loop_turn` sets the task's maximum number of rounds to `max(150, loop_turn)`. For example, `--args '{"loop_turn":300}'` allows up to 300 rounds. Tasks can finish earlier. Omitted, non-integer, or non-positive values use the service default (normally 150 rounds). Complex mode ignores this argument.

VikingBot Simple and Complex modes start a local conversation with the first task ID. Pass `--args '{"session-id":"cmp_…"}'` on a later run to continue that conversation. Each run has its own task ID for polling and cancellation. The session JSONL records parallel worker turns with their assignment identifiers.

Every accepted execution returns `202 Accepted` with the ordinary TaskRecord:

```json
{
  "status":"ok",
  "result":{
    "task_id":"cmp_0123456789abcdef",
    "task_type":"compile",
    "status":"pending",
    "stage":"queued",
    "resource_id":"viking://resources/research-wiki"
  }
}
```

Use `Idempotency-Key` for execution retries and `/api/v1/tasks/{task_id}` for status or cancellation. Manual execution uses the current caller's credentials. A GLOBAL caller may set `args.owner_user_id` on a one-off run to make another user the task owner; the task is then visible to and cancellable by that owner, while files and Runtime still use the caller's credentials.

If a source directory has been deleted or moved, a new execution returns HTTP `404` / `NOT_FOUND` before creating a task. The error identifies the missing Viking URI with `details.type="compile source directory"` and asks the caller to update the configuration's source directories before retrying. Permission errors remain separate. Recovering an existing submission with the same `Idempotency-Key` does not revalidate its source directories.

### CLI and SDKs

For agents with the full `ov` CLI, mount the entire [ov-cli Skill directory](https://github.com/volcengine/OpenViking/tree/main/examples/skills/ov-cli), including `references/`. The agent can then load guidance for Compile, Privacy or ACL as needed.

```bash
ov compile create --compile-name research-summary --from viking://resources/research \
  --to viking://resources/research-wiki --skill viking://agent/skills/llm-wiki \
  --args '{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10}}'
key=$(uuidgen)  # Generate once per submission and reuse for retries
ov compile --compile-name research-summary --idempotency-key "$key"

ov compile list --limit 20
ov compile get research-summary
ov compile update research-summary --auto-update false

ov compile runs list research-summary --limit 5
ov compile runs get research-summary "$task_id"
ov compile runs outputs research-summary "$task_id" --limit 20
```

Pass `--args '{"is_full_mode":true}'` to force a full compile for this run only. Omit `--from`, `--to`, `--skill`, and `--instruction` when running by name.

After a timeout, retry with the same identity, arguments and key to avoid duplicate tasks. Use the `task_id` returned by the submission or run history. For lists and run outputs, pass the previous page's `next_cursor` to `--cursor`. `ov compile list` shows your own configurations by default. Use `--compile-name <name>` to filter by name. Administrators can use `--scope account` to list all configurations in the account.

`ov compile update` reads the current configuration, merges the requested changes, and submits the result. Omitted fields are preserved. `--from` replaces all sources. Supply a complete `--update-schedule` to change the schedule or `--auto-update false` to pause it. Scheduled runs require a server with scheduling enabled. Updating the configuration does not start a run.

`--args` replaces only the supplied top-level keys. Use `--unset-arg style` to remove the saved top-level key `style`. Repeat the flag to remove multiple keys. Only keys visible in `ov compile get` can be removed. Do not set and remove the same key in one update.

When the server returns a `revision`, the CLI sends it back so the server can detect concurrent edits. On conflict, read the configuration again and review the changes before updating. Avoid concurrent edits on older servers that omit the revision.

`--args` is a JSON object. Creation requires `--compile-name` and returns that configuration name; either execution form returns a task ID.

::: code-group

```python [Python]
created = client.create_compile_task(
    ["viking://resources/research"],
    "viking://resources/research-wiki",
    "viking://agent/skills/llm-wiki",
    compile_name="research-summary",
)
task = client.compile(compile_name=created["compile_name"])
```

```ts [TypeScript]
const created = await client.createCompileTask({
  compile_name: "research-summary",
  from: ["viking://resources/research"],
  to: "viking://resources/research-wiki",
  skill: "viking://agent/skills/llm-wiki",
});
const task = await client.compile({ compile_name: created.compile_name });
```

```go [Go]
created, err := client.CreateCompileTask(ctx, "research-summary", openviking.CompileInput{
    FromURIs: []string{"viking://resources/research"},
    To: "viking://resources/research-wiki",
    Skill: "viking://agent/skills/llm-wiki",
})
if err != nil { return err }
task, err := client.Compile(ctx, openviking.CompileRequest{CompileName: created["compile_name"].(string)})
```

:::

The Python example uses `SyncHTTPClient`; use `await` with `AsyncHTTPClient`.

### Configuration and run history

| HTTP API | Result |
|----------|--------|
| `GET /api/v1/compile/config?compile_name={compile_name}` | Public saved inputs, scheduling, creation and execution times |
| `POST /api/v1/compile/config/update` | Replace configuration identified by body `compile_name` |
| `GET /api/v1/compile/configs` | `configs` and `next_cursor`; page boundaries follow configuration name order, with each page ordered by `last_run_time` descending (null last) |
| `GET /api/v1/compile/runs?compile_name={compile_name}` | `runs` and `next_cursor`, newest first by `created_at` and `task_id` |
| `GET /api/v1/compile/runs/{task_id}?compile_name={compile_name}` | One frozen run |
| `GET /api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` | Changed output files derived from run snapshots; `outputs` and `next_cursor` |

Configuration lists default to `scope=user`. Account admins can use `scope=account` to list configurations across users in their account. The optional `compile_name` filters the list by name.

Run history is scoped to the current account and user and is queried by `compile_name`. A configuration with no matching runs returns an empty list; requesting details or outputs for a missing run returns `404`.

List endpoints accept `limit` (1–100, default 20) and an optional `cursor`. Pass `next_cursor` unchanged; null ends pagination. Output items contain `uri`, `snapshot_id`, `latest_snapshot_id` and `change_type`. `snapshot_id` is the run's output snapshot; `latest_snapshot_id` is the file's latest change version at query time (null if no history). It may identify a later deletion, in which case reading that version returns `404`.

#### Run and snapshot retention

Compile keeps runs from the last 15 days or the latest 15 full-success runs for a compile-name; the latest incremental baseline and runs still in progress are always kept. Cleanup runs every five minutes and only reclaims Compile-created snapshots that are no longer referenced by a retained run or the current baseline. One-off Compile task cleanup follows a stricter rule: it only reclaims snapshots created by the expired task itself; one that another configuration still uses stays in the reclaim record until a later cleanup reclaims it. Snapshots created by other runs, including ones the task reused, are reclaimed automatically by the cleanup of the run that created them. Snapshots saved manually by users are never removed.

After a run record is removed, reading it from the detail and output endpoints fails. When a run has no file changes, Compile does not create a new snapshot and instead uses the account's current snapshot. If that snapshot was created by an expired run under another compile-name and is reclaimed, reading the reused run's historical outputs or version fails. Compile execution is unaffected.

Configuration updates require `compile_name`, `from`, `skill`, and top-level `auto_update`. Optional `instruction` and `args` replace their saved values. Omit `to` or pass null to keep the saved output directory; providing a different directory switches the configuration to it. The old directory keeps its generated outputs and `compile_target=true` tag, and the new directory must not be an ancestor or descendant of the old one.

Pass the configuration's `revision` as the top-level `expected_revision` in the update request. If execution inputs or scheduling settings have changed, the server returns HTTP 409 and leaves the current configuration intact. Omitting this field skips the revision check.

Only the configuration owner or the executor saved on the configuration can update it. When `from`, `to`, and `skill` match their saved values, directory permissions are not revalidated, so a revoked target permission does not prevent disabling a scheduled task; changed values are still validated.

To re-enable automatic updates, explicitly supply a top-level `update_schedule` in UTC. For other updates, omit this field or pass null to keep the saved plan. Disabling automatic updates preserves the plan and clears the next trigger time. Do not put scheduling controls in update `args`.

Updating a configuration does not start Compile or reset invocation times. Changing `instruction` or `args.model_name`, editing a Skill, or switching Skills preserves the last successful incremental baseline. An incremental run processes newly added source directories in full. Changing the output directory `to` clears the baseline, so the next run is a full compile. To reprocess all sources with the updated configuration, pass `args.is_full_mode=true` when running by name.

Configuration list entries include `updated_by`. It starts as the configuration owner's user ID. On update, the caller can supply a top-level `updated_by` string of at most 255 Unicode characters. If omitted, the server records the authenticated user's ID.

Private fields in nested `args` are redacted from public responses and encrypted for execution: unchanged public arguments preserve their private values, editing a nested subtree containing private fields requires resending those fields, and deleting the subtree removes its saved private values.

Creation and execution times are in Unix seconds.

- `task_first_create_time` records when `POST /api/v1/compile/create` saves the configuration. The value remains fixed after creation.
- `last_run_time` records the most recently accepted new task's `created_at`. It is null until the first acceptance. Failed or cancelled executions retain this time, and idempotent replay does not advance it.
- `last_task_id` and `last_task_status` identify the latest accepted task and its status. Each is null before the first run or when missing from a legacy configuration. Possible statuses are `queued`, `running`, `committing`, `completed`, `failed`, `cancelled`.

Manual and scheduled submissions both update `last_run_time`. `last_triggered_slot` and `next_triggered_slot` return the previous and next scheduled trigger times in UTC, respectively. Manual execution does not advance them.

A saved run freezes `task_id`, `actor`, `status`, `created_at`, `started_at`, `finished_at`, `params`, `result`, `error`, and `meta`. `params` contains the full public inputs and scheduling configuration accepted for that run. `result` contains `created`, `updated`, and `deleted` counts, plus `completion_status: "noop"` when execution was skipped. Its metadata is limited to:

| Field | Meaning |
|-------|---------|
| `trigger` | `initial` for the configuration's first accepted run, regardless of trigger source or execution outcome; subsequent runs use `manual` or `scheduled` |
| `mode` | Actual strategy, `full` or `incremental` |
| `base_snapshot` | Successful source baseline used for this run, or null for a full calculation |
| `start_snapshot` | Frozen source and target state at execution start |
| `finish_snapshot` | Retained target state after publication or completed rollback; null until committed |
| `skill_snapshot_id` | Null. Compile no longer snapshots the Skill; runs recorded earlier keep their saved value |
| `noop_reason` | Present only for no-op runs. `empty_sources` indicates that the source directories meet the skip condition below. `no_changes` indicates that the incremental plan has no changes. |
| `model_id` | Last nonempty model or endpoint ID reported by Runtime, omitted if unavailable |
| `token_usage` | Cumulative `input_tokens`, `output_tokens`, `cache_read_input_tokens` and `cache_creation_input_tokens`. Failed or cancelled runs may also include counts. Omitted if unavailable. |
| `error_code` | Error code recorded on execution failure |

No-op runs may reuse the start snapshot. Compile is skipped when there is no successful baseline and every `from` directory has zero indexed files and is either empty or contains only files whose names start with `.`. The run ends as `completed` with `result.completion_status: "noop"` without submitting to Runtime. With a successful baseline, the incremental plan still runs so deletions are processed. Failure and cancellation do not advance the successful source baseline. Public configuration, run and task responses do not expose execution credentials.

Successful runs publish an output snapshot. A complete run advances the incremental baseline when it adds, modifies, or deletes target files. After partial delivery, an incremental run can also advance the baseline without target changes if it processes every added or modified source and verifies the contents against the frozen source snapshot. After rollback, restored files may take time to become searchable.

### Check Compile availability

```http
GET /api/v1/compile/capabilities
```

Uses the current authentication context and takes no request parameters. Returns `200 OK`:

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

| Field | Meaning |
|-------|---------|
| `configured` | Whether a Compile execution endpoint is configured |
| `can_create` | Whether the current authentication context permits submission to that endpoint |
| `reason_code` | `NOT_CONFIGURED` when no endpoint is configured; `API_KEY_REQUIRED` when a remote endpoint requires a forwardable OV API key; otherwise `null` |

An unavailable configuration is reported in the result with `can_create: false`, not as an HTTP error. This checks configuration and credentials; it does not probe backend health or validate a particular Compile request.

### Compile routing embeddings

`POST /api/v1/compile/embeddings` embeds transient routing texts using the current authentication context, without indexing or retaining them.

Body: required `target_uri` (an existing resource or Skill namespace target with read access); optional `texts` (string array, default `[]`, at most 32 texts, each 1–1024 characters and not whitespace-only); optional `expected_model` (model fingerprint; a non-empty value must match the current model).

Returns `200 OK` with `status: "ok"` and `result: {"model": "...", "vectors": [...]}`. Vectors follow input order; empty `texts` returns only the model fingerprint and an empty vector array.

### Find a task by submission key

```http
GET /api/v1/compile/submissions/{key}
```

Use this endpoint when a task creation response was lost or timed out. Pass the same key that was sent in the optional `Idempotency-Key` header of `POST /api/v1/compile`.

| Parameter | Location | Type | Required | Description |
|-----------|----------|------|----------|-------------|
| `key` | Path | string | Yes | 16–128 characters; only letters, digits, `:`, `.`, `_`, and `-` are allowed |

```bash
curl http://localhost:1933/api/v1/compile/submissions/studio-compile-001 \
  -H "X-API-Key: your-key"
```

Returns `200 OK` with `status: "ok"` and the existing OV task record in `result`, using the same structure as the task creation response above. Lookup is scoped to the current account and user and does not create a task. A missing submission, including a key used only by another user, returns `404`; an invalid key returns `400 INVALID_ARGUMENT`.

Use the task owner's credentials to look up a submission key. To retry creation, reuse the same caller identity, `Idempotency-Key`, and request parameters. Reusing a key with different parameters under the same task owner returns `409`. Without this header, creation does not provide a submission key for this lookup.

### Get task status

For ordinary user requests, a task is visible only to its creator; missing tasks and tasks owned by another user return `404`. ROOT queries have separate administrative visibility and cannot cancel tasks.

```http
GET /api/v1/tasks/{task_id}
```

```bash
ov task status cmp_01abc
```

Terminal task responses also contain the result or error.


### Cancel a task

```http
POST /api/v1/tasks/{task_id}/cancel
```

```bash
ov task cancel cmp_01abc
```

A running Compile task enters `cancelling` until execution stops and required cleanup completes. Recovery uses the frozen target start snapshot and only affects `to`; source directories are not restored. Publication or rollback must finish before final state convergence, and failures or cancellation do not advance the successful incremental baseline. Repeated cancellation of an already cancelled task is idempotent.

| Status | Typical stages |
|--------|----------------|
| `pending` | `queued` |
| `running` | Execution stage reported by the backend, such as `agent` or `writing` |
| `cancelling` | Settling in-process work and resource cleanup |
| `completed` | `completed`, `salvaged` |
| `failed` | Stage where the failure occurred; the response contains `error` |
| `cancelled` | `cancelled` |

### Legacy endpoints

The following legacy VikingBot proxy routes on OV are retired and return migration guidance only:

```http
POST /bot/v1/compile
GET /bot/v1/compile/{task_id}
POST /bot/v1/compile/{task_id}/cancel
```

Create tasks through `/api/v1/compile`; inspect and cancel them through `/api/v1/tasks/{task_id}`.

## Runtime execution API

The execution service configured by `compile_api.base_url` provides the following endpoints for OV. Applications submit tasks through the Compile API above.

### Create an execution task

```http
POST /runtime/v1/tasks
Idempotency-Key: <OV task_id>
```

```json
{
  "task_type": "compile",
  "payload": {
    "from": ["viking://resources/research"],
    "to": "viking://resources/research-wiki",
    "skill": "viking://agent/skills/wiki",
    "instruction": "Organize the sources into a knowledge base."
  }
}
```

Both `task_type` and `payload` are required. Only `task_type="compile"` is supported. The `payload` always contains resolved `from`, `to`, `skill`, optional `instruction` and Runtime `args`, and the server-owned execution plan. Runtime does not resolve `compile_name` or receive schedule controls. A one-off full plan does not require a source snapshot. Unsupported types or invalid payloads return `4xx` without creating an execution task.

OV forwards the current user's OV API key in `X-API-Key`. It also sends `X-Gateway-Token` when `compile_api.gateway_token` is configured. These credentials must not appear in public task results.

An accepted request returns `202 Accepted` with an execution identifier:

```json
{"session_id": "session-123"}
```

Repeated requests with the same `Idempotency-Key` from the same user must return the same `session_id` without executing again. Use `session_id` to inspect or cancel execution on the backend; applications use `task_id` to inspect their OV task.

Creation requires HTTP `202` and a nonempty `session_id`. Status, cancellation, and archival require HTTP `200`. A successful status request can report a failed task. Read the `status` field to determine the outcome.

If creation or polling times out, returns an unexpected HTTP status or invalid response, or reports `failed`, the kernel stops polling and restores the target from its starting snapshot without advancing incremental progress. When a Compile task fails, both the Task and the run store the error code in `result.code`. On a user stop, the kernel attempts cancellation once for a known session and proceeds with local rollback even if Runtime returns `cancelling`.

### Inspect or cancel an execution task

```http
POST /runtime/v1/tasks/status
POST /runtime/v1/tasks/cancel
```

Both endpoints accept this request body:

```json
{"session_id": "session-123"}
```

Both return an execution status, for example:

```json
{
  "status": "running",
  "stage": "compile: agent",
  "error": null,
  "meta": {},
  "result": null
}
```

The `status` is one of `pending`, `running`, `cancelling`, `completed`, `failed`, or `cancelled`. Cancellation may return `cancelling` until execution has stopped and cleanup has finished, then return `cancelled`. Repeated cancellation of a terminal task returns its current terminal state. Both inspection and cancellation must enforce task ownership.

### Archive an execution task

```http
POST /runtime/v1/tasks/archive
```

The request contains the required `session_id` and optional original task `args`, using the same authentication and task ownership checks as status requests. The endpoint is a no-op placeholder: it returns `200 OK` with `{}` without modifying or deleting the task, and can be called repeatedly.

OpenViking attempts to archive a known session before committing or rolling back local changes. Archival failures leave the task outcome unchanged.

## Related documentation

- [Background Tasks](17-tasks.md) - generic task inspection, cancellation, and listing
- [Context Compilation](../context-compilation/01-overview.md) - Compile scenarios and examples
- [Skills API](04-skills.md) - managing the Skills used by Compile
