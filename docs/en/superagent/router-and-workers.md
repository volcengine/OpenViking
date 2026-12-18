---
description: "SuperAgent's Router and Worker scheduler: MCP tool boundaries, 8-state machine with Task Rounds, candidate task scoring, and 3-tier directory cleanup."
---

# Router and Worker Scheduling Architecture

SuperAgent separates conversational response (**Router**, lightweight single egress) from long-running execution (**Workers**, isolated per-task directories and CLI sessions) behind a uniform MCP tool protocol and Core scheduler.

## Why Not Built-In Runtime Subagents {#why-not-builtin-subagent}

| Aspect | Runtime Built-In Subagent | SuperAgent MCP Tools + Core Scheduler |
| --- | --- | --- |
| **Lifecycle** | Bound to parent turn; lost on Runtime switch or restart | Persisted in SQLite; Router dispatches and keeps chatting |
| **Cross-runtime** | Divergent CLI APIs; missing on some runtimes | Any non-interactive CLI works; per-task model/runtime overrides |
| **Quota handover** | Fails immediately on rate limits | 30-min cooldown + seamless handover with same workdir and tail context |
| **Single egress** | Can bypass Freshness Fence and `outbox` | Workers have no send tools; all delivery passes Router checks |
| **Live follow-ups** | Hard to inject mid-run updates or bounce misroutes | Live hooks pull `task_route` inputs; `task_handback` returns misroutes |
| **Multi-round reuse** | Destroyed on exit; same PR re-clones repo | `task_rounds` reuses workdir and session per deliverable |

## Router vs. Worker Tool Permissions {#tool-protocol}

Core filters one tool catalog by `router` / `worker` / `workerShared` flags and issues per-round authority tokens verified over `actions.sock`.

![Router and Worker tool boundaries](/superagent/07-router-worker-tools.en.svg)

Three runtime guardrails:
- **Router tool budget (`RouterToolBudget`)**: `PreToolUse` / `tool_call` hooks cap local work tools (`bash`/`read`/`edit`/`grep`/`websearch`) at **6 calls/turn** and **30 s/shell** (no `sleep`), prompting dispatch via `task_create` (Core MCP tools excluded).
- **No external writes from Workers**: Workers run unrestricted in `<workspace>/tasks/tN` (1 h shell cap on Pi/TRAE) with read-only shared tools plus `task_check`/`task_handback`/`task_report`. External publishes write handoff files for Router to verify and post.
- **Live input hooks**: Claude Code, Codex, and TraeX inject ephemeral `PostToolUse` + `Stop` hooks; Pi polls at `turn_end`; hookless runtimes use `task_check` plus up to 3 catch-up turns.

## 8-State Machine, Task Rounds, and Slot Scheduling {#state-machine}

![Worker state machine and 3-tier directory cleanup](/superagent/08-worker-lifecycle-and-dirs.en.svg)

### Eight States {#eight-states}

| Group | States | Semantics |
| --- | --- | --- |
| **Live** | `queued` / `running` / `waiting` | Waiting for slot / running / awaiting user reply (holds no slot; turns `dormant` after 5 days) |
| **Ended** | `done` / `blocked` / `dropped` / `failed` / `stopped` | First four reopen on follow-ups; `stopped` permanently rejects routing (use new task + `follows`) |

### Task Rounds: Reopen vs. New Task {#task-rounds}

Single boundary: **same deliverable vs. new deliverable** (derived from 221-task / 398-follow-up replay):
- **Same deliverable** (e.g. review fixes or CI on the same PR): `task_route(role="owner")` opens **Round N+1**, reusing workdir and native session (≤ 4 MB).
- **New deliverable**: `task_create` starts a fresh task; pass `follows=tN` to inherit conclusions, directory context, and fork session on the same runtime.
- **Misroute rollback**: `task_handback` restores the previous terminal state and returns inputs to Router's inbox.

### Slots, Cross-Runtime Handover, and Delivery Transactions {#slots-and-handover}

- **3 + 1 slots**: 3 regular slots (`OV_SUPERAGENT_WORKER_SLOTS`) + 1 reserved slot (`OV_SUPERAGENT_WORKER_RESERVED_SLOTS`) for follow-ups so active iterations are never starved by new requests.
- **Quota handover**: on rate limits / HTTP 402 or two transient failures, Core cools that runtime for 30 min, keeps `tasks/tN`, and passes up to 8 tail messages (≤ 6,000 chars) to a fallback runtime.
- **Atomic ledger**: `task_input_claims` ack only on round completion (replayed on crash); terminal state + `task_report_deliveries` commit in one SQLite transaction and clear only once Router replies or silences with `task_ids`.

## Candidate Task Recall and Scoring: `[daemon tasks]` {#recall-and-scoring}

```text
[daemon tasks] near this input: t42 [done 2h ago, 2 rounds] "Fix Python 3.13 import error" last asked: "CI failed, please check" (replies to its message, same thread)
```

### Fast Candidate Selection Across 100k Tasks {#candidate-pool}

`candidatesFor()` stays fully indexed (~**1.5 ms** across 100k historical tasks): non-dormant live tasks + latest **32** ended tasks, plus reply matches (`task_inputs`/`outbox`) and latest **10** same-thread tasks.

### Four Scoring Weights {#scoring-weights}

Non-owner inputs filter to same chat or reply hit first (owner can recall cross-chat), then take the top **3** with a 40-char latest-round snippet:

| Signal | Weight | Rule |
| --- | --- | --- |
| `replies to its message` | **+5** | Replies to task input or receipt/result (thread root counts only if sent by Agent) |
| `same thread` | **+4** | Matching `(chat_id, thread_id)` on any round |
| `waiting for this person` | **+4** | Task is `waiting` on the current speaker in the same scope |
| `similar words` | **+1** | Character-bigram cosine `> 0.25` (ranking tie-breaker only for non-owners; standalone for owner cross-chat) |

## Three-Tier Directory Cleanup and Unsaved Git Checks {#directory-management}

Runs hourly over `<workspace>/tasks/tN/`:

| Tier | Trigger | Action |
| --- | --- | --- |
| **Tier 1** | Ended ≥ **3 days** (`OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS=3`) | Prune rebuildable deps (`node_modules`, venvs, `__pycache__`, `.next`, Cargo/Maven `target`); keep source & `.git` |
| **Tier 2** | Ended ≥ **14 days** (`OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS=14`) | Run read-only `git status --porcelain` + `git log --all --not --remotes`; delete dir only if clean (errors fail safe and keep dir) |
| **Tier 3** | Total > **20 GB** (`OV_SUPERAGENT_TASK_DIR_BUDGET_GB=20`) | Oldest-first: prune all idle deps → delete clean dirs → last resort delete oldest unsaved dir with `task_dir_removed_unsaved` warning |

Safety guards: skips active/`follows` dirs, verifies `lstat`/`realpath` against symlink escapes, and moves dirs into `.trash` via **synchronous atomic `renameSync`** before async deletion so concurrent reopens never see half-deleted trees.
