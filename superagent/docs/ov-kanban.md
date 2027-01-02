# OV Kanban goals

SuperAgent can advance private, verification-driven multi-turn goals on a single-writer [OV Kanban](../../agent-plugins/skills/ov-kanban) board stored in OpenViking.

This requires the `workers` scheduler and a writable OpenViking connection. Multi-turn goals are reserved for outcome-dependent iterative work; predictable edits, single-pass tasks, ordinary external operations and ordinary restarts stay on ordinary worker tasks.

## How it works

- **Router-managed.** In the owner's direct chat (`p2p`), the Router manages goals and backlog items through the `goal` tool (`list`, `get`, `create`, `propose`, `approve`, `start`, `edit`, `answer`, `pause`, `resume`, `cancel`, `retry`, `handoff_result`). Every owner action requires an authenticated owner `p2p` `decision_id`, and mutations require the exact `revision` returned by `list`/`get`, `[daemon goals]` or `[goal handoff]`. There is no `/goal` slash command.
- **Backlog and review proposals.** Passing `status="open"` to `create` saves a goal in the backlog without starting a worker. Owners can also create a `timer` with `purpose="goal_review"` and `delivery={mode:"owner"}` from direct chat; when due, the Router may only `list`, `get` and `propose` unstarted candidates (`status="proposed"`, up to 5 per occurrence, with `rationale`). Proposed goals never auto-start.
- **Private `/tasks` view and Web Console.** In direct chat, `/tasks` groups active (including `handing_off`), waiting (`needs_user`/`proposed`), paused/blocked, backlog (`open`) and recently ended multi-turn tasks alongside ordinary tasks. `/tasks <id>` displays acceptance criteria, rationale, per-turn progress, decisions, handoff details and revision-checked controls (`start`, `approve`, `pause`, `resume`, `answer`, `retry`, `stop`). Arguments to `/tasks answer|resume|start` are omitted from the shared router journal. The Console's **Goals** page (`#/goals`) shows the same board in four lanes (Backlog, In progress including `handing_off`, Attention, Finished) with handoff details and pause/cancel controls; write actions require the Console API key. Group `/tasks`, `/task` and `/status` never expose private goals.
- **Structured Router handoffs.** When a step requires a Router-executed action (`restart` or `external_action`), the worker attaches structured `handoff` (`kind`, `target`, `action`, optional `payload`, `needs_approval`). Approved handoffs transition to `handing_off` and persist a durable `goal.handoff` inbox item (exempt from `maxAgeMs` expiry). On startup, `goals.restore({ wake: false })` reconciles `inbox_pending` **before** `inbox.restore()` can wake an idle Router and consume the row. `goal(action="handoff_result")` is strictly bound to the active Router turn carrying that exact `goal-handoff:<handoff_id>:<inbox_id>` receipt, refuses unauthorized/group turns without leaking private summaries, and returns only minimal status metadata. For `kind="restart"`, `outcome="restarting"` sends the owner notice through the Core outbox directly (no `notify_owner`/`decision_id` needed); on reboot, only a clean shutdown targeting this exact instance auto-transitions to `succeeded` for post-restart verification, while external targets or unexpected crashes transition to `blocked` (`中断未确认`).
- **One turn per verified step.** Each goal turn runs in a fresh worker session carrying the current board file. A worker advances the goal by calling `task_report` with `state="done"` and `goal={ complete, evidence, next }`. Only `complete=true` with a final `draft` closes the goal. Turn budgets default to 5 steps (range 1–50). Repeated identical output/next-step pauses the goal.
- **Owner notifications.** Routine confirmations state only the deliverable and verification plan. Questions, blocker drafts and final results go out as standalone text without IDs, turn counts or control instructions; details stay in `/tasks <id>` and OpenViking.

## Storage and sync

- Local state lives in three SQLite tables (`ov_goals`, `ov_goal_writes`, `ov_goal_handoffs`) plus five columns on existing task tables (`tasks.kanban_id`, `tasks.kanban_criteria_version`, `task_reports.kanban_json`, `task_reports.kanban_turn`, `task_reports.kanban_handoff_json`) and `timers.purpose` (for `goal_review`). `ov_goals.origin_scope` enforces the per-occurrence proposal cap atomically.
- Remote state lives under `viking://~/resources/kanban/ovsa-<instance>/<name>.md` and `archive/<name>.md`. The daemon Core is the sole writer; the `ov-tools` write layer blocks direct writes into `resources/kanban/ovsa-*`.
- First writes to a new main or archive file use `mode="create"` directly without a pre-read (falling back to a read on `409`/`ALREADY_EXISTS` for lost-ack recovery).
- Subsequent archive appends read only the trailing two lines via `offset`/`limit=-1` (`archive_lines`, `archive_tail`, `archive_tail_lines`), avoiding O(N²) full-archive rereads while still verifying continuity, lost-ack replay and `expected_timestamp_version` preconditions. Any conflict, deletion or identity mismatch stops further work and sets `sync_error` until resolved and retried.
- Before notifying the owner, the Core skips the redundant remote verification read only when the same `drive()` cycle just published that exact revision; restarts and delayed retries still re-read the remote file first.

## Worker exit handling

The 30-second post-report exit deadline (`REPORT_EXIT_GRACE_MS`) applies only to multi-turn goal workers (`task.kanban_id`), which always start each step in a fresh session. Ordinary chat workers are not forcibly stopped after filing a final report, so their `native_session` checkpoint is preserved and `task.turn_completed` records `status: "completed"` when a final report was already filed.

## Notes

- All three stacked parts of the split series are complete on this branch (PR 1 core loop + OV sync, PR 2 backlog/`goal_review`/Console, PR 3 structured handoffs + review fixes).
