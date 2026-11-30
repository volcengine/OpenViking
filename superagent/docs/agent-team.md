# Agent Teams (Pi workers)

A Pi worker can work as a small team: it becomes the Lead, spawns teammates,
and the team coordinates through a shared task board. It is the same shape
DeepSeek Harness gives its subagent trees — a durable board of tasks with
owners, dependencies and write scopes (`@deepseek-ai/dsh-agent-team`) — built
for the runtime OpenViking SuperAgent actually runs.

Only the Pi runtime gets it. DSH, Codex, Claude Code, TraeX, OpenCode,
Antigravity and Durable workers keep working alone: their teammates would
either duplicate a subagent facility the runtime already has, or need a
process model the daemon does not supervise.

## What the worker sees

A Pi worker's tools gain four board tools:

| Tool | Does |
|---|---|
| `team_task_create` | Add a task: title, what done means, dependencies, write scopes, optional assignee |
| `team_task_list` | The board: state, owner, revision, readiness, dependencies, write scopes, members |
| `team_task_get` | One task in full, with the revision an update must echo |
| `team_task_update` | Claim (`in_progress`), complete (`done`), release or reopen (`open`), edit, reassign |

and one Pi extension tool, `team_spawn`, which starts teammates (below).
The worker's policy gains an Agent Teams section that tells it when splitting
is worth it and how to write the brief.

A teammate's tools are *only* the four board tools. It cannot report on the
task, deliver anything, or read chats: the Lead still does all of that.

## The board

- **Scope.** One board per task, at `<dataDir>/workers/<task>/team.json`. It
  survives turns and restarts, and goes away with the task's directory.
- **Tasks.** Ids are `task-1`, `task-2`, …; states are `open`, `in_progress`
  and `done`. A task is *ready* when it is open and every task it depends on is
  done; only then can it be claimed.
- **Owners.** Any member may claim a ready task, which makes it theirs. Only
  its owner or the Lead changes it afterwards; only the Lead reassigns.
- **Compare-and-set.** Every change carries the revision the caller read. A
  stale revision is refused (`TEAM_TASK_STALE_REVISION`) rather than applied
  over newer work.
- **Write scopes.** Workspace-relative files or directories a task plans to
  touch. Overlap with another in-progress task is reported in the tool result
  and never blocks a claim: it is a warning to coordinate, not a lock.
- **Bounds.** At most 256 tasks per board and 6 teammates per turn.

## Teammates

`team_spawn` starts each teammate as `pi --mode json -p` in the task's
working directory, with its own session directory
(`<dataDir>/workers/<task>/team/<name>`), the same model, effort and isolation
flags as the Lead, and a fresh context window. Up to four run at once; each is
stopped after 30 minutes. The call returns when they all finish, with each
one's final message.

The Lead writes the brief; teammates do not see its conversation. A brief that
names the board task, the deliverable, the files it may write and how to prove
it is done is what makes a team work; anything less wastes the process.

A teammate is not trusted with the Lead's authority: the daemon mints a token
for it (`POST /v1/team/member`, under the Lead's) that names the task and the
teammate, reaches only the board tools, and ends with the Lead's turn. A
teammate is also not given `PERSONAL_AGENT_TEAM_CONFIG`, so its Pi process
does not register `team_spawn` at all and cannot spawn a team of its own.

## Where the pieces are

| File | Role |
|---|---|
| `team-board.mjs` | The durable board: tasks, revisions, dependencies, write scopes |
| `actions/tools.mjs` | The four tool definitions (`TEAM_TOOLS`) |
| `actions/service.mjs` | Authority: who sees the board and what they may change |
| `actions/api.mjs` | `POST /v1/team/member`, the teammate mint |
| `tasks.mjs` | Teammate tokens, minted for the Lead's turn and dropped with it |
| `pi-team-extension.mjs` | `team_spawn`: the teammate process, its environment and result |
| `worker-executor.mjs` | Gives a Pi worker the extension and its team config |
| `conversation-policy.mjs` | When to split, and how to run the team |

## Limits

- Teammates share one working directory. The write scopes are advisory:
  nothing stops two members from editing the same file.
- A teammate's result is text the Lead reads; there is no live message channel
  between members. Coordination happens on the board and through the brief.
- Board changes start nobody. A teammate acts only while its own run is going.
- Teammates run inside the Lead's turn, so a lead that never finishes leaves
  no teammate running but also no report.
