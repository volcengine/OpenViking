# Compile

## Identify the job

- For a saved job, use `ov compile list` and `ov compile get "$name"`. Reuse the saved inputs. If multiple jobs match, ask which one. Inspecting a job or its outputs never requires starting a run.
- For a new saved job, identify its name, source directories, output directory and compilation Skill URI (the server-side recipe). Check paths with read-only listings. For a wiki, check whether `viking://system/compile/example-skills/llm-wiki/SKILL.md` is available. Ask about scheduling only when requested.
- Repeat `--from` for multiple sources. The output must be separate from every source, with no parent-child overlap.
- Ask one question covering only missing or ambiguous details. Use the host's question card if available, otherwise ask in chat. Wait for the answer before writing or running anything. Stop if the user cancels.

For a one-off Skill compile, use `ov compile --from "$source" --to "$target" --skill "$skill"`. This starts immediately without creating a named job or recording it in a saved job's history.

## Compile rules

Target the current user's rules root. Provide `--instruction`, one or more `--from` URIs of existing resources, or both. Omit `--skill`, `--args`, `--compile-name` and `--idempotency-key`.

```sh
ov compile --to viking://~/memories/rules --instruction "Confirm before deleting files."
```

Check `ov task status "$task_id"` before retrying. Each accepted submission creates a separate task.

## Save or update

```sh
ov compile create --compile-name "$name" --from "$source" --to "$target" --skill "$skill"
```

Reuse the returned `compile_name` for later commands. To schedule a daily run at 10:00 UTC on creation, add `--args '{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10,"minute":0}}'`. Confirm ambiguous time zones and convert local times and weekdays to UTC. Scheduling requires an enabled server scheduler.

For an existing job, change only the requested fields. Use `ov compile update "$name" --instruction "$text"` to change the instruction. To set the same schedule:

```sh
ov compile update "$name" --auto-update true \
  --update-schedule '{"frequency":"daily","hour":10,"minute":0}'
```
For hourly schedules, use `{"frequency":"hourly","interval_hours":5,"minute":15}` instead (1–23 hours, optional `minute`).

Use `--auto-update false` to pause. To resume, pass both `--auto-update true` and `--update-schedule` with a UTC schedule. A new `--from` replaces all sources, changing `--to` resets the incremental baseline, and `--args` replaces supplied top-level keys. To remove a saved key shown in `args`, use `--unset-arg <key>`. On a revision conflict, reread the configuration and review intervening changes before retrying. Check the saved configuration after updating. Neither saving nor updating submits an immediate run.

## Run and verify a saved job

Only submit a run when requested. Generate a fresh UUID for each intended submission.

```sh
key=$(uuidgen)
ov compile --compile-name "$name" --idempotency-key "$key"
```

After a timeout, retry with the same key, identity and arguments. If the key was lost, inspect history before submitting again. Use `ov task status "$task_id"` or the host's task tool to check progress. A task ID confirms submission only.

```sh
ov compile runs list "$name"
ov compile runs get "$name" "$task_id"
ov compile runs outputs "$name" "$task_id"
```

Select the requested run from history. For lists and outputs, pass `next_cursor` to `--cursor` while more results are needed. Report the run status and actual changed URIs. If `result.completion_status` is `noop`, report `meta.noop_reason` and explain that no new output was generated.
