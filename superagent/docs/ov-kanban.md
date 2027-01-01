# OV Kanban goals

SuperAgent can advance private, verification-driven multi-turn goals on a single-writer [OV Kanban](../../agent-plugins/skills/ov-kanban) board stored in OpenViking.

This requires the `workers` scheduler and a writable OpenViking connection. Multi-turn goals are reserved for outcome-dependent iterative work; predictable edits, single-pass tasks, ordinary external operations and ordinary restarts stay on ordinary worker tasks.

## How it works

- **Router-managed.** In the owner's direct chat (`p2p`), the Router manages goals through the `goal` tool (`list`, `get`, `create`, `edit`, `answer`, `pause`, `resume`, `cancel`, `retry`). Every action requires an authenticated owner `p2p` `decision_id`, and mutations require the exact `revision` returned by `list`/`get` or `[daemon goals]`. There is no `/goal` slash command.
- **Private `/tasks` view.** In direct chat, `/tasks` groups active, waiting (`needs_user`), paused/blocked and recently ended multi-turn tasks alongside ordinary tasks. `/tasks <id>` displays acceptance criteria, per-turn progress, decisions and revision-checked controls (`pause`, `resume`, `answer`, `retry`, `stop`). Arguments to `/tasks answer|resume` are omitted from the shared router journal. Group `/tasks`, `/task` and `/status` never expose private goals.
- **One turn per verified step.** Each goal turn runs in a fresh worker session carrying the current board file. A worker advances the goal by calling `task_report` with `state="done"` and `goal={ complete, evidence, next }`. Only `complete=true` with a final `draft` closes the goal. Turn budgets default to 5 steps (range 1–50). Repeated identical output/next-step pauses the goal.
- **Owner notifications.** Routine confirmations state only the deliverable and verification plan. Questions, blocker drafts and final results go out as standalone text without IDs, turn counts or control instructions; details stay in `/tasks <id>` and OpenViking.

## Storage and sync

- Local state lives in two SQLite tables (`ov_goals`, `ov_goal_writes`) plus four columns on existing task tables (`tasks.kanban_id`, `tasks.kanban_criteria_version`, `task_reports.kanban_json`, `task_reports.kanban_turn`).
- Remote state lives under `viking://~/resources/kanban/ovsa-<instance>/<name>.md` and `archive/<name>.md`. The daemon Core is the sole writer; the `ov-tools` write layer blocks direct writes into `resources/kanban/ovsa-*`.
- First writes to a new main or archive file use `mode="create"` directly without a pre-read (falling back to a read on `409`/`ALREADY_EXISTS` for lost-ack recovery).
- Subsequent archive appends read only the trailing two lines via `offset`/`limit=-1` (`archive_lines`, `archive_tail`, `archive_tail_lines`), avoiding O(N²) full-archive rereads while still verifying continuity, lost-ack replay and `expected_timestamp_version` preconditions. Any conflict, deletion or identity mismatch stops further work and sets `sync_error` until resolved and retried.
- Before notifying the owner, the Core skips the redundant remote verification read only when the same `drive()` cycle just published that exact revision; restarts and delayed retries still re-read the remote file first.

## Worker exit handling

The 30-second post-report exit deadline (`REPORT_EXIT_GRACE_MS`) applies only to multi-turn goal workers (`task.kanban_id`), which always start each step in a fresh session. Ordinary chat workers are not forcibly stopped after filing a final report, so their `native_session` checkpoint is preserved and `task.turn_completed` records `status: "completed"` when a final report was already filed.

## Planned follow-ups

- Backlog states (`proposed`/`open`), `goal_review` timers and the Web Console Goals page.
- Structured Router handoffs (`handing_off`, `ov_goal_handoffs`, `handoff_result`).
