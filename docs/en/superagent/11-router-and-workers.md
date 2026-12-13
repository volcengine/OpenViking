---
description: "Router and Worker scheduling in OpenViking SuperAgent: why background tasks are built via MCP tool definitions rather than native subagents, Router vs. Worker tool permissions, the 8-state machine, candidate recall scoring, and three-stage directory cleanup."
---

# Router and Worker Scheduling

> **Applies to**: OpenViking SuperAgent `v0.5.8-final-preview` (`superagent/`).

Funneling every chat channel into one global Router session preserves cross-platform context, but a single session executes serially. If the Router clones repositories, runs test suites, or parses multi-megabyte logs inline, every other group stalls until that turn finishes. Conversely, spawning disconnected background sessions loses task state, blocks mid-flight follow-ups, and lets multiple agents speak into the same chat concurrently.

SuperAgent splits foreground interaction from heavy execution into **Router** and **Worker** layers. The Router stays responsive, handles quick replies directly, and delegates multi-step work to isolated background Workers through standard MCP tools. Workers report exclusively back to the Router, which delivers results through the single egress path.

## Why Not Reuse Native Runtime Subagents {#why-not-builtin-subagent}

Modern coding CLIs such as Claude Code, Codex, and Antigravity ship with built-in subagents, but using them for long-running group chat tasks runs into six architectural limits:

| Dimension | Native Runtime Subagent | SuperAgent MCP Tools + Core Scheduler |
| --- | --- | --- |
| **Lifecycle and blocking** | Bound to the parent session's single turn; interrupted turns, `/runtime` switches, or restarts discard subagent state | Task state persists in SQLite independently of Router turns; the Router dispatches and immediately serves other chats |
| **Cross-runtime compatibility** | Subagent APIs, events, and availability vary across CLIs | Any CLI with non-interactive execution works as a Worker; foreground and background can mix runtimes and override models per task |
| **Quota exhaustion handover** | Hitting a 5-hour limit or quota cap fails the subagent outright | Core cools down the exhausted runtime for 30 minutes and hands the same task directory plus trailing context to a fallback runtime |
| **Single egress and policy** | Subagents with outbound tools bypass Freshness Fence, Outbox idempotency, and `SOUL.md` tone | Only the Router can message users; Workers have zero outbound write tools and route all results through Core verification |
| **Mid-flight follow-ups and handback** | Safely injecting new constraints from chat or returning a misrouted request is unsupported | Core delivers follow-ups via `task_route` + runtime hooks and accepts misroutes back via `task_handback` |
| **Multi-round and multi-day reuse** | Destroyed on completion; next-day PR feedback starts from scratch | `task_rounds` reopens a new round on the same deliverable, reusing the workdir, clone, and native session |

Native subagents decompose computation inside one inference turn; a group chat background task is a persistent domain object spanning minutes, hours, or days. Expressing dispatch, follow-up, reporting, and handback as MCP tools lets one Core scheduler drive every external CLI uniformly.

## Which Tools Router and Worker Can Call {#tool-protocol}

`packages/daemon/src/actions/tools.mjs` defines a single tool catalog filtered by role flags (`router: true`, `worker: true`, `workerShared: true`). For each Worker turn, Core mints a turn-scoped authority token validated over a local Unix socket (`actions.sock`) during both tool discovery and invocation.

![Router and Worker tool permissions: Router holds outbound delivery, task orchestration, timers, and memory writes under a PreToolUse work-tool budget; Core manages SQLite task tables, 3+1 slots, and runtime handover; Workers receive task_check/handback/report plus read-only tools and pull live inputs via hooks](/superagent/07-router-worker-tools.en.svg)

This split enforces three boundaries:

1. **Router work-tool budget (`RouterToolBudget`)**: To keep the Router from stalling foreground chats with long local inspection, Core installs a `PreToolUse` hook (and `tool_call` interception in the Pi extension) capping Router local work tools (`bash`, `read`, `edit`, `grep`, `websearch`, etc.) at **6 calls per turn** and shell commands at **30 seconds** with `sleep` disallowed. Exceeding 6 calls blocks the tool and instructs the Router to delegate via `task_create`. Core MCP tools (messaging, memory lookup, task orchestration) do not count against this budget.
2. **Full local execution for Workers, external writes via handoff files**: Inside `<workspace>/tasks/tN`, Workers have no 6-call cap (shell timeouts extend up to 1 hour on Pi and TRAE CLI) and can call shared read-only tools (`openviking_find`, `openviking_read`, `list_chat_messages`, and requester-scoped `task_list`). Workers never see `send_message`, `reply_message`, `notify_owner`, `create_timer`, or `openviking_write`. When a task requires opening a PR, posting a doc comment, or uploading a file, the Worker stages the full payload, target IDs, and preconditions in a task-local handoff file (a file handed off to the Router to publish) referenced in `task_report`, and the authorized Router executes the external write.
3. **Live input hooks**: Suppose a Worker is 2 minutes into a 10-minute build investigation when the requester adds "only look at commits after 0.5.8". Earlier builds waited until the entire turn ended (median wait ~4 minutes, p90 > 2 hours). Core now uses runtime hooks so Workers pull `task_check` mid-turn:
   - **Claude Code / Codex / TraeX**: Core dynamically injects temporary `PostToolUse` (attaching new inputs via `additionalContext`) and `Stop` (returning `decision: block` when unread inputs exist) hooks at launch without modifying the user's global `~/.claude` or `~/.codex`.
   - **Pi**: The bundled extension pulls `[task input]` at `turn_end` and `agent_before_settle`.
   - **Hookless runtimes (such as Antigravity)**: Workers call `task_check` at checkpoints, and Core runs up to 3 automatic catch-up turns if requester-side inputs remain unread at turn end.

## 8-State Machine, Task Rounds, and Slot Scheduling {#state-machine}

Tasks persist across SQLite tables (`tasks`, `task_rounds`, `task_inputs`, `task_input_claims`, `task_reports`, `task_report_deliveries`, `task_handovers`, `task_workdirs`) following an 8-state lifecycle:

![Worker 8-state lifecycle and three-stage directory cleanup: top shows live states (queued, running, waiting -> dormant after 5d), stopped, and reopenable ended states (done/blocked/dropped/failed); bottom shows 3-day dependency pruning, 14-day clean removal with Git checks, 20 GB budget eviction, and atomic renameSync into .trash](/superagent/08-worker-lifecycle-and-dirs.en.svg)

### States {#eight-states}

- **Live states**:
  - `queued`: Created or given new input, waiting for a Worker slot.
  - `running`: A non-interactive CLI subprocess is actively executing the round.
  - `waiting`: Entered when a Worker calls `task_report(state="needs_user")` with a concrete question requiring human input or approval. `waiting` **occupies zero concurrency slots** and resumes the same round once answered. After **5 days** with no response (`OV_SUPERAGENT_TASK_DORMANT_DAYS=5`), the task transitions to `dormant`—retaining its directory and resumability while leaving the active working set (the pool of recent tasks checked on incoming messages).
- **Ended states**:
  - `done`: Deliverable completed.
  - `blocked`: Missing external prerequisite or access that nobody can clear immediately. Earlier versions treated `blocked` as live, causing stale tasks (such as a completed PR lacking permission to edit the description) to sit in the working set and hold directories for weeks; moving `blocked` to ended frees slots and working-set space while still allowing a new round once unblocked.
  - `dropped`: Nothing to do (not reproducible, already done, or entire round handed back).
  - `failed`: Execution failed.
  - `stopped`: Explicitly halted by requester or owner; **permanently rejects follow-up routing**—subsequent work must start a new task with `follows`.

### Task Rounds: When to Continue an Existing Task vs. Start a New One {#task-rounds}

Replaying a week of real traffic (221 tasks, 398 follow-ups) exposed both extremes of task scoping. Loose thread reuse reopened ended tasks on 307 of 398 follow-ups, roughly one-fifth of which were unrelated new requests. Conversely, forbidding reopens split a single 12-round PR review cycle into 10 chained tasks and 17 redundant repo clones.

SuperAgent draws the boundary at **whether the request advances the same deliverable**:

- **Same deliverable**: Addressing review comments on the same PR, fixing its CI, or implementing a fix directly from an investigation reopens **Round N+1** via `task_route(role="owner")`, reusing the existing directory and native session (when present and <= 4 MB).
- **Separate deliverable**: Filing a new bug in the same thread or writing a separate document after research calls `task_create`; when dependent on prior output, passing `follows=tN` injects the parent task's conclusions, artifacts, and directory into the brief and forks its session under the same runtime.
- **Reverting misroutes**: If a Router mistakenly reopens an ended task for an unrelated message and the Worker returns every input of that round via `task_handback`, Core rolls the task back to its previous ended state and re-queues the returned message in the Router inbox.

### Concurrency Slots, Runtime Handover, and Atomic Delivery {#slots-and-handover}

By default Core allocates **3 regular Worker slots** (`OV_SUPERAGENT_WORKER_SLOTS=3`) plus **1 reserved slot** (`OV_SUPERAGENT_WORKER_RESERVED_SLOTS=1`) dedicated to follow-ups and new rounds on existing tasks, keeping active iterations from queuing behind sudden bursts of brand-new requests in other chats.

When a Worker hits quota exhaustion (Claude Code 5-hour cap, Codex usage cap, HTTP 402) or fails 2 transient retries, Core places that runtime on a **30-minute cooldown**, writes a `task_handovers` record, preserves `tasks/tN`, extracts up to the last **8 transcript turns (6,000 chars max, excluding bulky tool output)**, and resumes on a fallback runtime with an instruction to inspect directory state and avoid duplicating external actions.

Input claims (`task_input_claims`) are acknowledged only after the Worker turn succeeds; crashes release claims automatically for replay. Transitioning a task to an ended state and writing `task_report_deliveries` commit in the same SQLite transaction, and delivery receipts settle only when the Router actually replies or logs silence referencing `task_ids`.

## Candidate Task Recall and Scoring: `[daemon tasks]` {#recall-and-scoring}

Because SuperAgent does not blindly bypass the Router on thread matches, Core injects a compact `[daemon tasks]` hint before each inbound message enters the Router:

```text
[daemon tasks] near this input: t42 [done 2h ago, 2 rounds] "Fix Python 3.13 import error" last asked: "CI failed, check logs" (replies to its message, same thread)
```

Recall and scoring live in `candidatesFor()` inside `packages/daemon/src/tasks.mjs` and run in two indexed steps.

### Finding Candidate Tasks Fast Across 100k Historical Tasks {#candidate-pool}

Scanning all tasks by status degraded to 89 ms at 100,000 historical tasks. Core now builds the candidate pool strictly through SQLite indexes:

- **Working set (`workingSet()`)**: All non-dormant live tasks (`queued`, `running`, and `waiting` within 5 days) plus the **32 most recently ended** tasks ordered by `ended_at_ms`.
- **Pulling back older tasks via replies and threads**: Even if a task ended weeks ago outside the latest 32, Core still finds it whenever the incoming message directly replies to an input or outbound message belonging to that task (`task_inputs` and `outbox` indexes) or lands in the same thread as its latest **10 tasks**.

At 100,000 historical tasks, `candidatesFor()` stays around **1.5 ms** per lookup.

### Four Scoring Signals {#scoring-weights}

Non-owner messages are first restricted to same-chat or reply matches (only the owner can recall cross-chat), then scored additively:

| Signal | Weight | Match Rule |
| --- | --- | --- |
| `replies to its message` | **+5** | Replies to a routed input of the task or an outbound receipt/result sent by the Router for it; for thread root replies, counts only when the root message was sent by the agent |
| `same thread` | **+4** | Matches `(chat_id, thread_id)` from any round of the task |
| `waiting for this person` | **+4** | Task is `waiting` on this sender within the same scope |
| `similar words` | **+1** | Character-bigram cosine similarity (`> 0.25`, works for both CJK and English) between message text and task `title + summary`. **Constraint**: never recalls a task on its own for non-owners—only breaks ties once an exact signal hits; standalone lexical recall is enabled only for owner cross-chat follow-ups |

Candidates sort by score descending, then `updated_at_ms` descending, keeping the top **3**. Because a task's original `title` can drift after multiple rounds, the hint also includes the first 40 characters of the active (`now on:`) or final (`last asked:`) round request.

## Three-Stage Directory Cleanup and Unsaved Git Protection {#directory-management}

Each task runs inside `<workspace>/tasks/tN/`, frequently cloning repositories and installing `node_modules` or Python virtual environments. Cleanup must bound disk usage without silently destroying unpushed local branches.

`task-dirs.mjs` and `tasks.mjs` run a first sweep 1 minute after startup and hourly thereafter across three stages:

1. **Stage 1 · Ended 3 days (`OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS=3`): prune rebuildable dependencies.** Removes `node_modules`, Python venvs containing `pyvenv.cfg`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`, `.nox`, `.gradle`, `.next`, `.nuxt`, `.turbo`, `.parcel-cache`, and `target` adjacent to `Cargo.toml` or `pom.xml`. Source files, `.git`, and artifacts remain intact; if the task reopens later, the brief notes that dependency folders were pruned.
2. **Stage 2 · Ended 14 days (`OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS=14`): remove directory and Worker session after read-only Git check.** SQLite task records stay permanently, while the workdir and private session are removed only if Git checks pass. For each candidate directory, Core runs `git status --porcelain` (uncommitted/untracked files) and `git log --all --not --remotes --format=%H -1` (local commits on any branch, tag, detached HEAD, or stash not on a remote), always passing `GIT_CEILING_DIRECTORIES`, `GIT_OPTIONAL_LOCKS=0`, and `-c core.fsmonitor=false`. Any unsaved work—or any Git error or timeout—conservatively flags the directory as unsaved and skips age-based removal (pruning dependencies only).
3. **Stage 3 · Total usage over 20 GB (`OV_SUPERAGENT_TASK_DIR_BUDGET_GB=20`): oldest-ended-first eviction.** Prunes dependencies across all idle directories first; if still over budget, deletes oldest clean directories; if still over budget, removes oldest unsaved directories last and logs a `task_dir_removed_unsaved` warning.

Two filesystem safeguards prevent race conditions with concurrent task reopens:

- **Synchronous `renameSync` into `.trash`, asynchronous deletion**: Size scans are async, but choosing targets and moving them via `fs.renameSync` into a same-filesystem `.trash` folder execute synchronously with zero `await` in between. A concurrent reopen sees either the intact directory or a cleanly removed state, never a half-deleted tree; recursive deletion (`emptyTrash`) runs asynchronously afterward.
- **Active reference protection and symlink containment**: Directories owned by live tasks, referenced via `follows` by a live task, or belonging to `stopped` tasks whose process has not exited are skipped. Every target path is verified via `lstat` and `realpath` to stay within `<workspace>/tasks/tN`.

Next: [Group Message Gating](./12-message-gating.md).
