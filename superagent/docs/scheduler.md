# Scheduler

How accepted inputs reach the model. Set per instance with `agents[].scheduler`
in `config.json` (`OV_SUPERAGENT_SCHEDULER` in the daemon env), read once at start.
`ovsa setup` writes it for a new instance: `workers` on Pi, Codex,
TraeX, Claude Code or Antigravity, `legacy` on other runtimes. An instance without it runs
`workers`, and editing an
instance in setup keeps what it has; to change it, edit `config.json` and
restart the instance.

| Value | Behaviour |
|---|---|
| `legacy` | Every input goes into the running turn as soon as it arrives (Codex/TraeX `turn/steer`, Pi `steer`, ...); an idle runtime starts a turn with it. Group lines that arrive within 400 ms start one turn together. |
| `inbox` | While the model works, inputs wait and the model is told they are there; it reads them at a checkpoint. |
| `workers` (default) | The inbox, and the main session becomes a router: it hands longer work to worker sessions (on the router's runtime unless the owner selects another on the `/worker` card) and relays their results. |

With `legacy`, the prompt, the tool list, the policyHash and the database schema
are exactly what they were before the setting existed.

## Inbox

Two problems with putting every input into the running turn at once:

- A long task is interrupted by every new line, from every chat.
- Under load the model tends to answer the newest line and lose the older ones.

The inbox (`packages/daemon/src/inbox.mjs`) changes when and how inputs reach the
model, not what they look like: an input line is the same line either way, with
the same `event=`, `message_id=` and authenticated tags.

### Flow

```
Connector event → Harness (validate, dedupe, ledger) → inbox_pending
                                                         │
          runtime idle ──────────────────────────────────┤── wake: start a turn with the oldest
                                                         │   waiting inputs (up to 20; the rest
                                                         │   are noticed in that turn)
          runtime working ───────────────────────────────┤── notice: one [daemon inbox] line,
                                                         │   ~3 s after the first input of a burst
          message_check / held delivery ─────────────────┘── deliver: oldest first, through the
                                                             runtime's own submit path
```

- **Wake.** An idle runtime starts a turn with the oldest waiting inputs. A
  direct line starts it at once, a group line after the legacy 400 ms burst
  window, so a burst still starts one turn.
- **Notice.** While a turn runs, the first waiting input of a burst arms a
  3-second timer that later inputs do not extend. The notice is one line per
  chat with new inputs: where (`chat=`/`thread=`/`source=`/`type=`), how many
  wait there, the latest senders, and `owner=1` / `mention=me` when the owner
  or a mention of the agent is among them. Its header counts every waiting
  input. It never carries message text, and it is not an input: nothing is
  decided on it. A chat already noticed is named again only when new inputs
  arrive there.
- **`message_check`.** The model reads waiting inputs at a checkpoint in its
  work, oldest first, optionally from one chat or thread. They are delivered
  through `AgentRuntime.submit`, so the runtime books them like any steered
  input: the cognition journal, the turn's inbound seqs (and so the decision
  check at turn end), and the `agent.steered` activity.
- **Turn end.** Inputs still waiting when a turn ends start the next one.

### Interplay with the Core

- **Freshness fence.** Unchanged: a delivery is still refused when a newer
  accepted input exists in its scope. Under the inbox that input may still be
  waiting, so the model could not reconsider anything. The refusal then
  delivers that scope's waiting inputs at once and says so; a `stay_silent` on
  a superseded input does the same.
- **Decisions.** An input counts as consumed when it is delivered, by a wake,
  `message_check` or a held delivery, exactly as a steered input does. Inputs
  never delivered are never nudged.
- **Durability.** Waiting inputs are rows in `inbox_pending` (created on first
  use, so a legacy instance never has the table). A restart delivers them
  again; rows older than the event age limit (`OV_SUPERAGENT_MAX_EVENT_AGE_MS`) are
  dropped like a stale event. Legacy keeps its known gap: an input inside the
  400 ms group window when the process dies is not delivered.
- **Runtimes.** The inbox needs the Core tools (`message_check`). A runtime that cannot take input mid-turn
  (`activeInput: queue-next-turn` in its snapshot: an OpenCode older than
  1.15.7 reports it once connected) gets no notices; its waiting inputs start its
  next turn.
- **Slash commands, approvals, meeting notes.** Slash commands and approval
  replies are handled by the Core before the inbox. Daemon notes about a chat
  (`[mail reply sent]`) and undecided-line reminders wait in the inbox like
  inputs. The meeting inbox keeps its own notice.

### Observing it

Activities `inbox.notified` (how many wait, how many are new) and
`inbox.delivered` (`reason`: `wake`, `check`, `held_delivery` or `drain`, the
inbound seqs, and `waitedMs`, the longest wait among them).

## Workers

With `workers`, the main session is a **router**. It still reads every input,
through the inbox above, and answers what is quick. A request that needs real
work (running or changing code, investigating, research, writing a document)
becomes a **task** (`packages/daemon/src/tasks.mjs`), and a **worker** does it:
a separate session, on the runtime the workers' settings name (the router's
unless the owner set another on the `/worker` card). The worker never talks to
people; it reports, and the router relays the report where the request was
made. The router stays the only outlet, so every check on the delivery path
(authority, freshness fence, thread placement, bot fuse, approvals, outbox
idempotency) applies to what a worker produced, without a second copy.

```
input ─▶ inbox ─▶ router ──task_create / task_route──▶ task (SQLite) ──▶ worker turn
                    ▲                                                      │
                    └──────── [task report] (through the inbox) ◀── task_report
router ──reply_message / send_message──▶ ActionService ──▶ Connector
```

### Tasks

A task is a row in `tasks` (created on first use, like `inbox_pending`): its
origin (the input the result answers: `event=`, `message_id=`, chat, thread, requester),
title, the router's note (≤ 30 words of routing facts, never a plan), status,
the worker's session, and the latest summary, draft, question and artifacts.
`task_inputs` holds every line routed to it, in order. `task_input_claims`
associates inputs with the turn reading them (including `task_check`); only a
successful turn acknowledges them. Failed or interrupted turns release their
claims so the inputs can be replayed. `task_reports` is the append-only list of
reports.

Status: `queued` (waiting for a slot), `running`, `waiting` (a question for a
person), and the ended `done`, `blocked`, `dropped`, `failed`, `stopped`.

`waiting` is the only status that keeps a task live without a worker on it:
its worker asked one thing a person can answer or do (decide, tell, grant an
access, confirm), and goes on in the same round when they do. A round its
worker cannot finish for a missing access or prerequisite that no one can
clear now ends `blocked`, like one that `failed`: the requester is told what
is missing, and the input that clears it reopens the task for a round. A
`blocked` task used to stay live until someone wrote to it again. Nothing
aged it: on one long-running instance six sat for up to twelve days with no
worker, counted as in progress by `/tasks`, kept in every input's working set
and holding their directories, one of them blocked only because its worker
could not edit a pull request's description after the work was done. A
daemon that starts on such tasks ends each, with its round, when its worker
last moved it.

A `waiting` task can wait as long: nobody may ever answer. With nothing for
`OV_SUPERAGENT_TASK_DORMANT_DAYS` (5 by default: a question asked on a Friday
is still near on Monday; 0 turns it off) it is **dormant**. It stays live: an
answer still goes on in the same round, and its directory stays held. But it
leaves the working set, so it no longer takes one of the three places in
every nearby input's `[daemon tasks]` line, nor counts as waiting for its
requester on everything they say in a direct chat. A reply to its messages
or a line in its thread still finds it, as do `task_list` with `for_event`,
`query` or its id; the default `task_list` names the dormant tasks in one
line, and `/tasks` lists them apart, in one line at the end. The router is
told that a question nobody answered for days drops out of its hints, and to
look an answer that comes that late up with `for_event`. Of tasks with equal
weight in a hint, the one that moved last comes first, not the one created
first: a live task created days ago no longer goes before one that ended
minutes ago.

### A task is one result, pushed forward in rounds

Both creation and routing check the connector account, tenant and chat.
Only the owner may contribute lines from another chat. When a follow-up changes
several tasks, route it as `owner` to each affected task separately.
Each worker receives its own copy. Use `context` for background only.
A Lark message assigned to several tasks stays shared across edits, even
if only one worker received the last correction. The router sees the
remaining candidates and decides which tasks need each change. Stopped,
dropped, returned and previous-round assignments are excluded. If none
remain, the edit wakes no worker. A message assigned to just one task
can still update or reopen it directly within the five-minute window.
When the owner reopens a task in another chat, the first new input
sets the chat for that round, including other lines in the same batch.
Only the current round holds inputs. Repeating a route returns the task
without reopening old rounds or reclaiming returned inputs. Routing uses
the current round's stored conversation even after its original event expires.

An explicit `owner` route can promote a background line only while the
round that received it is still active. Assignments to other tasks are independent.
A pending copy changes role once. A worker that already took the background
receives a new owner input. Once the receiving task has finished or moved to another
round, routing that same line as owner returns `duplicate: true` and leaves
the task unchanged. Use a new request to reopen finished work.

A week of online traffic (221 tasks) showed what happens when a task takes
whatever arrives near it: 307 of 398 follow-ups reopened a task that had
already reported, some a day later, and a task became "the thread's worker".
About a fifth of the follow-ups asked for another result (a PR after an
assessment, a review of a new revision, an unrelated bug), and people's talk
among themselves went to the worker as if it were the requester's. A follow-up
sent to a task that was still working waited for that turn to end: four
minutes at the median and over two hours at p90.

Refusing every input to an ended task fixed that, at a cost. Work that keeps
going on one result after it was delivered (a pull request reviewed, fixed and
rebased over a dozen exchanges) became a chain of tasks, each following the
last. A replay of twelve such exchanges on one pull request made ten tasks:
the router was shown three same-thread tasks with near-identical titles, every
task cloned the repository again (17 clones), and every task's first turn
copied the whole chain's session (1.7 MB of sessions for a final session of
265 KB). The copy did not even keep the prefix cache: the first model call of
each forked task read the inherited history uncached (2048 of up to 52k tokens
cached), because the system prompt named each task's own directory (see
Workers), while the router, carrying on its own session, had nearly all of it
cached.

So a task is one result someone keeps pushing forward (an answer, a fix, a
pull request, a document), and it takes only what is about that result:

- **The router decides by what an input asks for.** Input that changes,
  narrows, corrects or adds a condition to a task's work, or answers its
  question, is `owner` input for it while it works. After it reported, more
  work on what it delivered (a change, fix or re-run of its pull request,
  branch or document; the fix for what its investigation found) is `owner`
  input too, and reopens it. Another result (another question or answer, a
  review, a document, a fix or change of something else) is a new task, which
  **follows** the task it builds on (`task_create` with `follows`,
  `parent_id`): its brief carries that task's request, its last round's
  request, summary, last answer, artifacts and directory. When unsure, the
  router creates the new task: a wrong split costs a fresh start from that
  task's work, a wrong merge makes a worker do unrelated work and keeps the
  person waiting behind it. People's talk, a remark on a result included,
  never reopens a task. The `[daemon tasks]` line lists the tasks near an
  input (same thread as any of their rounds, a reply to their messages,
  waiting for this person), what each is doing (`working`, `waiting for … for
  2d`, `done 12m ago, 3 rounds`) and the first 40 characters of what its current
  round asks (`now on:`) or its last one asked (`last asked:`): a title is
  written when a task is created and says nothing of its later rounds. A
  reply to a message the router sent for a task counts as a reply to that
  task's message whether the router decided on the round's origin or on a
  later input there: the delivery that settled the task's report names that
  message (about 4% of relayed results in replays were otherwise not linked).
  "Same requester" is no longer a reason, and similar words only rank what an
  exact signal found, or point the owner across chats. Similar words look only
  at the working set (live tasks but the dormant ones, and the 32 that ended
  last, about a day of tasks online); the exact signals reach past it: the task a line replies to,
  and the latest ten tasks asked in its thread, however long ago. Every one of
  these reads goes through an index (the working set by end time, a message's
  task, a thread's tasks), so a hint costs about the same with 100 000 tasks as
  with 1 000 (1.5 ms measured; reading the working set by status took 89 ms at
  100 000). The rule for a working task is the one from before rounds,
  unchanged.
- **An ended task takes a new request as a round.** `owner` input to a task
  that is `done`, `blocked`, `dropped` or `failed` reopens it for its next round
  (`task_rounds`); `context` reopens nothing, and a `stopped` task stays
  stopped (work on it again is a new task that follows it). A round records
  where it was asked and by whom: its report says `round=N`, its origin is that
  round's message, so the answer goes there and an answer there settles that
  round's report. A round that reopens a task which ended `blocked` or
  `failed` is told so, with why, and to check first whether that still
  stands. A delivery that names the task (`task_ids`) settles the
  reports of the round it answers, never the task's other rounds: the round
  it was decided on (its origin, or another input of it), else the rounds
  asked where it went; only an answer given where no round was asked settles
  every round. So when two rounds' reports wait, asked in two threads, the
  reply in one leaves the other offered. Reports of earlier rounds stay
  deliverable while the task works on the next. The working task holds its directory again: what the sweep did to it
  is undone where it can be (a removed directory is made again, empty, and its
  clean-up marks are cleared) and the brief says what is gone. The worker's
  session carries on when it is still there and under 4 MB; otherwise
  (deleted with the directory, cleaned up by Claude Code, Codex or TraeX themselves,
  or too large) the round starts a fresh session from the task record, round
  by round. A turn whose CLI says the session it resumed is gone ("No
  conversation found", "no rollout found", `conversation "<id>" not found`) runs again the same way instead of
  failing the task. A round may take the follow-up slot.
- **A round that is not the task's never happened.** When the worker hands
  back every request line of a round, nothing of that round is relayed (a
  report it filed is kept, settled as handed back), and the task goes back to
  how it ended, with the summary and answer of its last real round (not of an
  earlier round handed back too). The router
  decides on the handed-back lines as new inputs.
- **Assignments.** By default, creation rejects an input held by a live task. An exact create
  replay returns its task ID even after completion. An explicitly independent
  item can use a stable `work_key` on a single trigger. The pair of original
  sequence and key is unique. A different request with that key is rejected.
  Use distinct, narrow titles so each worker knows its part of the original
  request. Keep writes to one resource in one task. Use `follows` for a
  separate dependent result once the parent has supplied it. Keys do not
  increase capacity, grant permission or change the owner-only cross-chat rule.
  A replay of one unkeyed pre-upgrade request can reuse a completed task
  only when its original input and plain assignment match uniquely.
- **Live input for workers.** New task inputs reach a working worker within a
  step instead of after its turn. Nothing is pushed: the worker's own runtime
  pulls them (`task_check` under the worker's authority) at two points, after a
  model step or tool call and when the run is about to end, and adds them to the
  session; at the second point the run goes on instead of ending.
  - Pi: `pi-mcp-extension.mjs` on `turn_end` and `agent_before_settle`.
  - Claude Code, Codex and TraeX: `task-input-hook.mjs` as a `PostToolUse` hook
    (`additionalContext`) and a `Stop` hook (`decision: block`), the hook format
    the three CLIs share. Claude Code gets them in the worker's `--settings`;
    Codex and TraeX as `-c hooks.<event>=[…]` overrides for that run, which need
    `--dangerously-bypass-hook-trust` (worker runs already bypass approvals and
    the sandbox). Nothing is written to `~/.codex`, `~/.trae` or `~/.claude`.
  Both points are where Pi's own `steer` delivers too; a long tool call still
  finishes first. An Antigravity worker has neither: new inputs reach it when
  it calls `task_check` itself, or on its next turn (lines from the requester's
  side start a catch-up turn, see Workers; a `context` line waits for the next
  turn, if there is one).
- **Workers hand back what is not theirs.** `task_handback` (worker) returns
  routed lines that ask for something else; a task that fails or is stopped
  hands back the follow-ups no turn ever took. Each handback reaches the
  router as one `[task handback]` item. It identifies other assignments so
  the router can address only the unfinished part for the returning task.
  A return leaves all other copies intact.

### Router tools

The compact task tool lists the allowed and required fields of each action.
The list follows the active worker-choice and profile settings. It also
identifies compatibility fields that an action ignores. Reopening
uses the route fields only. Notes and worker settings belong to creation.

| Tool | Does |
|---|---|
| `task_create` | A task from the named input lines (`trigger_ids`, the first one is the origin), a title, an optional note, and `follows` when it builds on a task's result as a separate one; with [profiles](#worker-profiles), a `worker_profile` ID, or with `agents[].taskWorkerChoice`, the task's own `runtime`, `model` and `effort` (see A task's own runtime, model and effort). |
| `task_route` | Lines for a task: `owner` (something on the result it works toward or delivered; for an ended task, a new round) or `context` (background for a task at work). Refused for a stopped task, and `context` for an ended one. |
| `task_stop` | Stops a task and its worker; only when the requester or the owner asks. |
| `task_list` | The working set (every live task but the dormant ones, named in one line, and the 32 most recently ended), one task in detail, the tasks one person asked for (`for_event`), or a search over titles, dormant tasks included. Each line says how long a task has been working and whether its latest result was sent (how long ago, as which message). |
| `send_task_progress` | With `agents[].taskProgress`: a worker's interim result from a `[task progress]` item, in the router's words, as an interim reply to the request (see Interim results). |

Routing an input to a task records it as decided (`decisions`, `silent`), so the
turn-end check does not ask again; the relayed result records the delivery over
it.

### Workers

A worker turn is one run of its task's runtime CLI in its non-interactive
mode, resuming the task's own session (`worker-executor.mjs`):

| Runtime | Turn | First turn of a task that follows one on the same runtime |
|---|---|---|
| Pi | `pi --mode json -p --session-id <task> ...` | `--fork <its session file>` |
| Codex | `codex exec --json ...`, then `codex exec resume <thread>` | `codex exec ... fork <its thread>` |
| TraeX | `traex exec --json ...`, then `traex exec resume <thread>` | `traex exec ... fork <its thread>` |
| Claude Code | `claude --print --output-format stream-json --session-id/--resume <task>` | `--resume <its session> --fork-session --session-id <task>` |
| Qoder | `qoderclicn --print --output-format stream-json --session-id/--resume <task>` (Global: `qodercli`) | none: the summary in its brief |
| Antigravity | `agy --gemini_dir=<its config home> --output-format stream-json -p ...`, then `--conversation <id>` | none: the summary in its brief |

A task that follows another starts from a copy of that task's session when the
session is still there and at most 4 MB, else from the summary in its brief.
The copy is meant to keep the provider's prefix cache, and how much it keeps
depends on the runtime. First model call of a copy into another task's
directory, measured:

- **Pi: 97% cached.** Pi names the working directory at the end of the system
  prompt and records a new one as a later system update, but folds that update
  into the first system message for providers without mid-conversation system
  messages (`openai-completions` by default): one changed character before all
  the history, and only 2048 tokens were cached. So every worker's system
  prompt names the same directory, "the task directory your brief names"
  (`pi-mcp-extension.mjs`, on `before_agent_start`); the brief names it, and
  the worker's shell and file tools start there.
- **Claude Code: the whole copy.** It appends the change of directory after
  the copied history.
- **TraeX: 98% cached.** Its exec is Codex's (the same flags, events, hooks
  and thread files, in `~/.trae/cli/sessions`), but the copy keeps its cache;
  measured through the daemon's executor, a follows task's first turn into
  another task's directory.
- **Codex: only its fixed prefix** (system prompt and tools, about 12k
  tokens). Codex keys the prompt cache by thread (`prompt_cache_key`), which a
  fork changes, and nothing sets it. Resuming a task's own thread, as each
  later turn and round does, is 99% cached.

Antigravity cannot copy a conversation, so a task that follows one there
starts from the summary in its brief. Its config home is built for each turn
as the router's is, with the worker's Core tools in `config/mcp_config.json`
(as `superagent_worker`: agy keeps tool schemas by server name in its own
shared directory, and the router's are `personal_agent`'s) and its policy as
always-on rules in `config/rules/`, split between sections to stay under agy's
24 KB rule limit.

No process runs between turns, so an idle task holds nothing. Workers run
only on the runtimes whose catalog entry declares `worker: true` (the six
above); DSH, OpenCode, GitHub Copilot, and Factory Droid have no
worker mode, and `task_create` tells the router to handle the request itself
when workers are set to run there. A task keeps its
runtime while it works (see Runtime, model and effort).
Qoder workers use the same launch isolation as its router, with only the
task-authorized Core MCP server. They resume sessions in their task directory;
new inputs reach them through `task_check` or the next turn. See
[Qoder runtime](qoder-runtime.md#workers).
Three turns run at once by default, plus one slot only a follow-up to an
existing task may take; both counts can be set in the daemon env and changed
for one instance at runtime (see Slots). Each task works in a directory under
`<workspace>/tasks/` (see Task directories).

A worker's own shell is not capped like the router's: it may build, test and
wait. Pi's `bash` alone has no default timeout, so a Pi worker's command
without a `timeout` is stopped after 300 seconds and none may ask for more than
3600; the worker's policy says so, for builds and test runs that need longer.
Codex returns a long command's output after at most 30 seconds and lets it run
on; Claude Code gives a command 2 minutes unless it asks for up to 10. TraeX
waits for a command to end, so a TraeX worker's commands are stopped after an
hour (`--shell-tool-timeout`), the longest a Pi worker's may run, and its
policy says so.
Every worker is told to search with the bundled `rg` rather than `grep -r`, in
its own directory first, and never over a whole home directory, `/`, or the
OpenViking SuperAgent installation and data. Its working directory is its task
directory, but nothing else confines it.

A worker's policy is `agent/worker.md`, the router's rules that hold for its
work too, its shell/runtime rules, and task-specific Standing preferences.
It does not load the instance Soul. The bundled Worker policy is read anew each
turn and has no user-editable Soul or OpenViking configuration entry. The shared rules are lines of `boundaries.md`, `openviking.md`
and the instance's connector sections that end with `<!-- worker -->` (the
information boundary, the ordinary work a request authorizes, reading
OpenViking, the mailbox), under the headings they sit under there; the router
reads the same lines without the marker. Standing preferences are the owner's
and the current round's requester's, read from OpenViking for every turn as
the router's recall reads them after a line (`OVRecall.preferencesFor`); a
turn goes on without them when OpenViking is slow or down. They are appended
to the current turn input, not the cached developer prompt. Missing preferences
are explicit and never relax known privacy constraints. A changed or unknown
fixed policy rebuilds the native session through the existing task-ledger
recovery path while keeping the task directory and artifacts; an unchanged
policy continues to resume. Legacy or incompatible parent policies are not
forked into new tasks. Preferences retain their existing work and draft priority; they cannot change
the fixed policy or tool permissions. Speaking and participation remain the
router's responsibility.

Its first input is the brief: the original input lines, who asked and where,
how a reply reads there (the origin connector's lines marked
`<!-- draft -->`: plain text, length, quoting), the router's note, the task it
follows, the requester's earlier tasks in that chat (in a direct chat, all of
theirs), and its directory. Its Core tools are `task_check` (lines routed to it
since it last looked), `task_report`, `task_list` (only what its requester asked
for, scoped like that list) and the reads (chat and thread history, search,
media, mail, OpenViking reads); never a delivery, a decision, a timer or a
memory write. Worker eligibility is declared in the existing tool catalog
(`worker` / `workerShared`) and checked for both discovery and execution, along
with connector capabilities. Its authority token is valid for its turn only.

A turn ends with the latest final `task_report` (`done` with a ready-to-send
draft, `needs_user` with one question, `blocked`, `dropped`, `failed`), or,
without one, the worker's last words as an `unstructured=1` result. Before a
report is relayed, inputs the requester added during the turn must be in it:
if any were not read, the worker runs again (up to three times). Past that the
report goes out as the result so far, marked `working=1`, while the worker goes
on with the newest input. A turn that failed for a passing reason (429, 5xx, a
reset connection) runs again, twice at most, unless its worker had already
filed its final report: that report stands, the inputs the worker had taken by
then are acknowledged, and only lines it took after the report make a catch-up
turn. A model error Pi retried past by itself does not fail the turn.

A successful turn records a session checkpoint. A failed or interrupted turn
starts a new session with the persisted request history, routing note, previous
summary/draft and artifacts, and an instruction to check existing work before
repeating outside actions. A preallocated session ID or turn counter alone is
never evidence that Claude can resume a session. Recovery can repeat work;
outside actions are not guaranteed to run exactly once.


### Runtime, model and effort

Workers have settings of their own, apart from the router's
(`worker-settings.mjs`, kept in SQLite): the runtime, fallback runtime, slots
and per runtime the model and effort. The owner sets them on the owner-only
`/worker` card in a direct chat (`worker-card.mjs`). Unset, the runtime, model
and effort follow the router, as workers did before: the router's runtime, and
its model and effort when the worker runs on the same runtime (the CLI's own
default on another). So the router can run where workers cannot (DSH) and hand
work to workers on Codex, or the two can use different models on one runtime.
The fallback follows the router's `fallbackRuntime` unless the card sets one or
turns it off.

A task takes its runtime, model and effort when it starts, and keeps them as
long as its session goes on. Changing a setting, or the router's runtime,
never moves a task that can carry on where it is: tasks at work finish where
they started, and a task that reopens for a new round goes on in its session,
on its runtime, model and effort. Only a new task, or a round whose session
cannot go on (gone, too large, or never checkpointed), takes the settings of
the moment; such a round starts a fresh session anyway, from a handover when
that is another runtime. The one exception is a runtime that cannot serve:

- **Out of quota.** A turn that fails with a used-up quota, usage or billing
  limit (Codex "You've hit your usage limit", Claude Code "5-hour limit
  reached", `insufficient_quota`, an overdue balance, a 402) marks its runtime
  out for 30 minutes, for every task. The task moves at once, without a retry
  on that runtime. While a runtime is out, new tasks and new rounds start on
  the fallback, and a queued task about to take a turn there moves before it
  runs. After the pause, the first task to try the runtime finds out whether
  it is back. Selecting the worker runtime or fallback on the `/worker` card lifts its pause.
- **Still failing.** A turn that fails for a passing reason (5xx, overloaded,
  a reset connection, a dropped stream: what the CLI calls transient or the
  router's failure policy calls recoverable) runs again on its runtime twice,
  as before; if it still fails, the task moves.

A task that must move goes to the runtime workers are set to, when that is
another one, else to the fallback: by default the router's `fallbackRuntime` when workers can run there (none unless configured). Never to a runtime that
is out itself. One round moves at most twice for failures, so two failing
runtimes are not tried back and forth; with nowhere to go, the failure is
reported as before. A failure another runtime would share (a cancelled turn,
a rejected key, a bad request) moves nothing. A turn whose worker filed its
final report before the failure is complete: the report stands, and the
runtime is only marked out.

### A task's own runtime, model and effort

With `agents[].taskWorkerChoice` on (the default; `false` in `config.json`
turns it off, setup does not ask it, and the owner can also toggle it or reset
it to the `config.json` default from the `/worker` card with SQLite
persistence), `task_create` takes a task's own `runtime`, `model` and
`effort` over the workers' settings. Off, the tool has no such fields: the
Core refuses them in any call immediately, so a runtime or model a person names
takes no effect, and the tool tells the router to create the task without it
and say so. Switching it changes only `task_create`, not the model's session:
Core applies the change right away, and a running router session sees newly
added fields on its next tool list (fresh session, runtime switch, or restart).
The toggle leaves [worker profiles](#worker-profiles) untouched: `worker_profile`
stays offered, and the router still selects one by task fit, while it is off.
On:

- **When.** The router passes what the owner names for the work; it may pass
  a stronger or lighter model or effort when the work clearly calls for it,
  and never a runtime the person did not name. The tool's description gives
  the workers' own runtime, model and effort, and the runtimes that can start
  on this machine with their effort levels.
- **Who.** Only the owner's request chooses: the choice spends the owner's
  quota. For anyone else's request the router creates the task without one
  and tells them their choice is not applied; a call that carries one is
  refused.
- **Checked.** The runtime must be a worker runtime that can start here
  (`runtimeAvailability`). The model must be an id that runtime takes, never
  a name the catalogue lists for another runtime (the refusal tells the router
  not to add that runtime unless the person named it), and one the runtime
  lists here where it lists them in full (Codex's and TraeX's model cache,
  hidden models included; Pi's models with a key; `agy models`). The effort
  must be a level of the runtime, and of the model when that list says which.
- **Kept.** What was asked stays with the task through its rounds and moves.
  A task asked onto a runtime that cannot serve starts, or a fresh round
  starts, where a task leaving that runtime would go (the workers' runtime,
  then their fallback), and comes back to the asked runtime when a fresh
  session starts while it serves. The asked model applies on the runtime it
  was checked against, the asked effort on any runtime that has that level;
  elsewhere the task takes the workers' settings for that runtime.
- **Refused by the CLI.** A turn whose CLI refuses an asked model (Claude Code
  "There's an issue with the selected model", Codex "The '…' model is not
  supported") or effort (Codex relaying `unsupported_value` on
  `reasoning.effort`) runs again at once on the workers' setting; the task
  stops asking for it. A refusal of a model the workers' settings name fails
  the turn as before.
- **Told.** While a task's worker does not run as asked, the `task_create`
  result and each `[task report]` carry a `worker:` line with what it runs on
  and why, for the router to tell the person. `/task` shows what was asked,
  what a CLI refused, and the moves.

### Worker profiles

In the console, open **Instance settings → Worker Profiles** on an
instance using the workers scheduler. A read-only console shows a summary.
With console API key authentication and restart control, you can create,
edit or delete profiles. Give each profile a stable ID, a description
that distinguishes it from other roles and a runtime. Optionally set a
model, effort, inline instructions or installed skill names. Saving reserves
a restart of this instance. If someone else changed the list, reopen the
editor with the latest settings. Check the selected ID on task cards and
in task details, or search the task board by ID.

To introduce local file paths, edit `workerProfiles` in the existing
`agents[]` entry in `config.json` and restart the instance. The console
preserves configured paths and never returns the loaded file contents.
This example lets the router send implementation
work to Claude Code and experiment analysis to Codex. No model settings
are needed in the request.

```json
{
  "scheduler": "workers",
  "taskWorkerChoice": false,
  "workerProfiles": [
    {
      "id": "backend",
      "description": "Implement server changes and debug backend failures.",
      "runtime": "claude",
      "model": "sonnet",
      "effort": "high",
      "instructions": "Reproduce the failure first. Run the relevant regression tests."
    },
    {
      "id": "data",
      "description": "Analyze experiment metrics, SQL and data quality.",
      "runtime": "codex",
      "instructions": "State the cohort, time window and denominator for each rate."
    }
  ]
}
```

- The owner defines the allowed profiles. Each needs a unique `id`, a
  one-line `description` (up to 240 characters) and a worker `runtime`.
  Give profiles distinct responsibilities. The router sees these fields
  and optional `model` and `effort`, and chooses one `worker_profile` on
  `task_create` by task fit. Its choice depends on the model. Omission
  selects the existing default worker. An empty list preserves the original
  tool schema. Only profiles that can run here are offered: the runtime
  starts here, and lists the model and effort where it lists them in full.
  The daemon checks this at startup and every 10 minutes. If none of the
  configured profiles can run here, the schema omits `worker_profile`.
- When the router passes a configured profile that cannot run now (for
  example, from a tool list it received earlier), the Core still creates
  the task, on the default worker, and the result says why. Each time a
  profile becomes unusable, the owner gets one message with the reason and
  how to restore it. Tasks go back to the profile once it can run again.
  Passing a profile that is not configured creates no task.
- Only owner requests can select a profile. Later inputs reach a profile
  task as they reach any other task: members of the same chat can answer a
  waiting worker, correct ongoing work or ask for a new round via
  `task_route` with role `owner`. Only the owner can route inputs from
  another chat.
- Individual overrides are enabled by default. When the owner names a
  runtime, model or effort, the router keeps a matching profile only if
  every setting named is that profile's own; otherwise it passes what the
  owner named without a profile. With nothing named, it chooses a matching
  profile first and adjusts model or effort by difficulty only if no
  profile fits. The Core rejects combining overrides with a profile.
- Set `taskWorkerChoice` to `false` as above to allow only profiles and the
  default worker. A runtime, model or effort a person names then does not
  choose the profile: the router selects by the work, and unless the
  profile it selects runs what they named, tells them their choice is not
  applied. A call that still passes a setting, with a profile or without,
  is refused as described above.
- Role guidance can be inline `instructions` or an `instructionsFile`
  (UTF-8, up to 16 KiB and 4096 characters). The optional `skills` list
  accepts up to 12 skill names or paths to `SKILL.md`. For example,
  `"skills": ["sql-review", "~/team/metrics/SKILL.md"]` looks up
  `sql-review/SKILL.md` under `~/.agents/skills` then `~/.codex/skills`
  and uses the second path directly. Use absolute or `~/` paths for files.
  The daemon reads the files at startup. If one of them is missing or
  unreadable, only that profile is disabled: the instance still starts, the
  owner is told which file, and its tasks go to the default worker until the
  file is restored and the instance restarts. The console refuses to save a
  list with a file it cannot read. Only configure trusted
  files. Each selected worker gets its role and the paths to consult on
  demand. These are instructions, with no change to CLI or MCP permissions.
  The fixed worker rules still apply. The router never needs the file contents.
- Profiles are limited to 16 per instance and 32 KiB of serialized
  configuration. The launcher sets `OV_SUPERAGENT_WORKER_PROFILES_JSON`
  separately for each daemon. A standalone daemon accepts the same JSON array.
- Check the selected ID in `/tasks`, `task_list` or the `task.created`
  activity. The task keeps that ID and its requested runtime through new
  rounds and quota fallback. Moving a profile to another runtime does not
  migrate existing tasks or apply the new runtime's model and effort to them.
- Saving in the console restarts the instance. If the profile still names
  the task's requested runtime, the next turn picks up the current model
  and effort under the [per-task rules](#a-tasks-own-runtime-model-and-effort).
  A model or effort change alone allows session reuse. The task skips
  values the runtime already refused.
- A change to the worker policy text (including the profile description,
  role instructions or resolved skill paths) makes the next turn rebuild
  the session from the task record. A follow-up cannot fork a session with
  incompatible policy text. Deleting a profile prevents tasks using it
  from starting another turn. Restore the profile ID or start a new task.
  A profile disabled at startup for a missing file stops its tasks the same
  way until the file is restored.

### Measuring delivery

The quality view measures first substantive replies, first confirmed reports
and completion from the same request receipt time. The first reply metric
counts an agent message to the requester, excluding reactions and private
owner notices.

The console measures assignment, queue, execution, relay and transport
times per round where timestamps exist. Completion requires confirmed results
for every observed, non-returned item in the window. Owner notices do not
qualify. The task timeline still shows the status of a bound owner notice.
Numbered deliveries require a distinct confirmed receipt for every
part at the same destination. The slow-reply rule uses the same first
substantive reply as the latency table. It flags replies sent at least
two minutes after receipt.

### Slots

`OV_SUPERAGENT_WORKER_SLOTS` worker turns run at once (3 by default), plus up
to `OV_SUPERAGENT_WORKER_RESERVED_SLOTS` more (1 by default) that only a
follow-up to an existing task (one that has run, or one that follows another)
may take, so new work cannot keep a person waiting on the task they are
already in, so at most the sum runs at once (4 by default); a reserved count of `0`
makes every slot equal. Both are daemon env, read at start: `env` in
`config.json` sets them for every instance of the deployment.

The environment sets the instance defaults. The owner changes the concurrent
worker count and follow-up reserved slots on the `/worker` card in a direct
chat; those per-instance overrides are stored in SQLite, survive restart and
take precedence over the environment. The card's two slot dropdowns list only
the common values (1–8 concurrent, 0–4 reserved) plus the current value and the
instance default, to stay short; the full validated range is 1–64 concurrent and
0–64 reserved, and any value in it is set by the text command
`/worker slots <n> [reserved <m>]` (`default` clears an override back to the
instance default). A changed count applies to queued tasks
at once by starting what now fits; running turns are not interrupted, and a
lowered count drains as they finish. `/tasks` and `/worker` show the counts in
force. The `/workers` command, including its settings subcommands, is no
longer available; the `/worker` card also sets the fallback runtime (the router's
`fallbackRuntime`, a chosen runtime, or off).

The default is the old 3 and 1. More slots buy more concurrent turns only
while the endpoint, the machine and the router can carry them: each turn is
its own runtime CLI process (hundreds of MB resident with its MCP adapter),
the router stays one serial session that creates each task and relays each
report, and a single task still runs one turn at a time. An endpoint that
enforces tokens or requests per minute is the first wall for most instances;
one with no such limit is bounded by memory and CPU first.

### Handover

One runtime cannot resume another's session. A task that moves (a new round
whose session cannot go on, on the runtime workers use now, or a runtime that
cannot serve) records a
handover (`task_handovers`): where it was (runtime, model, the session its last
turn ran in and that session's file) and why it moves. Its next turn starts a
new session on the new runtime, in the same task directory, from a brief that
begins with the handover:

```
[handover] You take this task over from a worker that ran on codex (gpt-5.6-sol). codex cannot serve any more for now: its quota or usage limit is used up ("You've hit your usage limit. …").
You run on pi, in the same directory (<workspace>/tasks/t12), with whatever that worker left there. Before you go on, check where the work stands (files, git status and branches) and what was already done outside the directory (commits, pushes, pull requests, comments, documents); do not repeat an outside action that was already done.
The last messages of that worker's session, oldest first (clipped; tool output left out):
| [input] [task t12] …
| [worker] Implemented slugify; tests pass. Pushing the branch next.
| [tool calls] exec_command {"cmd":"git push -u origin slugify"}
Its whole session, if you need more of it: ~/.codex/sessions/2026/11/19/rollout-…-<thread>.jsonl (Codex rollout JSONL: …). It is long: search or read only the parts you need.
The task record follows.
[task t12] …   (the rebuilt brief: every round's request, context, note, directory, summary, last answer, artifacts)
```

The last messages (`worker-transcript.mjs`) are read from the end of the
session file each runtime keeps (Pi in `<dataDir>/workers/<task>/`, Codex and
TraeX rollouts in their homes, Claude Code under `~/.claude/projects/`): the
inputs the worker got, its own words, and one line per tool call; at most
eight entries and 6,000 characters. Tool output and reasoning are left out:
they are long, and the directory holds the real state. The whole file stays
where it is, for the new worker to read when it needs more; earlier sessions
of the task are named too. Until a turn on the new runtime completes, every
brief carries the handover (a failed first turn, or a restart, does not lose
it); after that the new session carries on as any other. An Antigravity
session's last messages are not read: the handover names its transcript
(`~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`)
and the new worker starts from the task record.

`/tasks t12` shows a task's runtime, model and effort, and its handovers.

### Task directories

A task works in `<workspace>/tasks/<id>/`, where its worker clones, installs
and builds; its policy says to keep all of that inside the directory. Nothing
deleted these directories, and each can hold a clone, `node_modules`, virtual
environments and build output. The download caches (`~/.npm`, pip, uv) are
already shared, since workers use the same home.

What an ended task left is deleted in stages, counted from when it ended:

| After | Deleted | Kept |
|---|---|---|
| 3 days (`OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS`) | Dependency folders: `node_modules`, Python virtual environments (a folder with `pyvenv.cfg`), `__pycache__` and the test/type-checker caches, `.tox`, `.nox`, `.gradle`, `.next`, `.nuxt`, `.turbo`, `.parcel-cache`, and `target` next to `Cargo.toml` or `pom.xml` | Sources, changes, `.git`, results |
| 14 days (`OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS`) | The whole directory, and its worker's sessions | The task record |

Past `OV_SUPERAGENT_TASK_DIR_BUDGET_GB` (20 by default) for all task
directories, dependency folders go first and whole directories after, those of
the task that ended longest ago first. 0 turns each limit off. A directory a
live task works in, or reads as its parent's, is never touched, nor are those
of a stopped task until its worker process has exited, nor anything outside
`<workspace>/tasks/t<n>`. Links are never followed: a folder is deleted only
if it is still a real directory reached with no link on the way, and the trash
is removed as a whole, so a link in its place goes as a link. A task that
follows one whose directory was deleted starts from its report, as when its
session cannot be forked; one whose parent lost its dependency folders is told
to install again what it needs.

A directory whose git repositories hold work that exists nowhere else is not
deleted whole for its age: changes not committed (untracked files included),
or commits on a branch, a tag, a detached HEAD or the stash that no
remote-tracking branch has (a repository with no remote has nothing pushed).
That is often the very work a `blocked` task could not push. Its dependency
folders still go after 3 days; the directory goes only past the budget,
after every directory without such work, with a `task_dir_removed_unsaved`
warning. A repository git cannot answer for (a timeout, an error) counts as
holding such work; a `.git` git does not take for a repository counts as
none. The sweep asks git only about the directories it may delete whole,
read-only (`git status`, `git log --all --not --remotes`), with no optional
locks, no `core.fsmonitor`, and never about a repository above the one it
names.

The daemon sweeps a minute after it starts and every hour. Measuring runs in
the background; choosing what to delete and moving it to a trash folder next
to it happen in one step, so a task never starts in, or reads, a directory
being deleted, and the trash is emptied after. A round that reopens a task
makes it live again in that step's sense: what was already moved away is gone
(the round is told so), nothing more is. A directory a task used while
it was being measured waits for the next sweep. `/tasks` shows how much the
task directories took at the last sweep. Claude Code, Codex, TraeX and
Antigravity keep their own session files in their homes; those are not swept.

### What the router sees

```
[task report] task=t3 round=2 state=done title="排查飞书名字泄露" requester=陈锦
origin: chat=oc_... thread=omt_... source=lark message_id=om_... event=...
summary:
| ...
draft:
| ...
```

`round=` appears once a task has had more than one round; the origin is that
round's. Worker text is quoted (`| `), so it cannot pass for an input line. The router
receives the full stored draft (up to the 20,000-character reporting limit)
and presents it with `reply_message` to the origin `message_id=`. The worker writes a
complete result under its fixed policy without loading the instance SOUL. The
router applies applicable explicit SOUL instructions for reply language, tone,
length or organization; without them it relays the draft and question as written.
It preserves essential facts, conclusions, material caveats, required actions,
artifact references and the question, and keeps code, structured data and explicitly
requested exact deliverables intact. What happened since reaches the worker as
input. The router includes the line a `working=1` report asks for, joins reports
answered in one place, sends a reply the channel refuses for its length as a file,
and shares the permitted parts of a report when they still answer the request.
If an essential part needs the owner's decision, the router tells the requester
what is pending and asks the owner via `notify_owner`.

On channels supporting interim replies, the router can split a report across
messages according to the request and SOUL. Earlier text or sticker replies use
`interim: true` with the same task IDs and reply target. Only the last part
settles the report. This works even when mid-task progress updates are off.
Each interim part records its report IDs in the existing outbound journal
entry (`detail_json.reportIds`) in the outbox transaction. Reoffers
quote confirmed parts and label uncertain deliveries separately. An identical
interim part for the same reports and target keeps its idempotency key when
a newer input changes the decision fence or a delivery is already settled.

Group reports refresh their audience when leaving the inbox. If a newer
observation changes that audience before a report part goes out, the Core
refuses the send and returns the updated audience for the router to reconsider.

Ending a task and selecting its final report for delivery are committed together
in SQLite (`task_report_deliveries`). The inbox row, report's delivery timestamp
and report-to-inbox receipt then commit in one transaction, before waking the
router. The report ID is the idempotency key; consuming the inbox row does not
erase its receipt. Failed writes retry automatically and pending deliveries are
recovered at startup, without rerunning the worker. Task reports in the inbox
do not expire under the incoming-event age limit.

For a scheduled result, name the worker reports from this occurrence and
use the timer's configured destination. A chat reply also needs the original
creation event to prove its account, tenant and conversation. If that proof
is unavailable, use the configured send action instead of guessing a target.
For an ordinary timer, send numbered prefixes with the same timer decision
and report IDs. Submit the last part through the timer's finish action.
Timers that require a verified single delivery do not accept numbered parts.

The daemon records the final outbox ID and the evidence for each occurrence
in `timer_results`. On first use, it imports existing final receipts from the
activity log. After a confirmed send, retrying completion only settles the
original occurrence. Missing or conflicting evidence requires verification
before another attempt. Do not alternate old and new writers during upgrade.

For a sequence of requested text or file deliveries, set `report_part`
(`index` from 1 to `total`, 2–100 parts) with the same named reports and
destination throughout. Do not also set `interim`. Each reservation records
a row in `task_report_parts` in the outbox transaction. The key includes the
canonical content (file name and digest for local files), report set, target
and position. An identical retry reuses its receipt. Changing content, skipping
a position or advancing without success fails before connector invocation.
A restart can offer the next item after a confirmed part. The worker's
artifact list grants no send permission.

Only a confirmed receipt allows the next part. For a Lark thread root,
keep the reply in the authorized thread. Check a pending or uncertain
receipt before continuing. The daemon retains earlier parts after a
restart and shows the next number to the router. Reconcile incomplete
sequences before using an older daemon.

A final delivery or `stay_silent` settles only the selected reports. Use
`task_ids` for any shared request, including one that reopened multiple tasks, even if only one worker has finished.
To select a particular result from a task with several reports, include
its `report_ids` as well. The router can omit the report ID for a unique
answer to a resolved question or a confirmed catch-up draft when the
worker received the input being answered. A later message can be the
freshness fence without becoming the answer's source. An unnamed reply
on an unambiguous origin can settle that report. Acknowledging a later
input alone does not settle it.

The outbox reservation, report bindings and required decisions commit
together before the connector runs. A reservation prevents another offer
but does not prove delivery. If the outcome is uncertain, verify the
receipt before taking further action. Changing a caller label does not
clear a hold. Each report carries a receipt (`task-report:<id>`) that the
runtimes return when a router turn ends:

- a finished turn that left it unsettled offers it once more, marked
  `undelivered=1`; past that it is logged as `task.report_unrelayed`;
- a failed, abandoned or stopped turn offers it again as it was (up to three
  times), and so does a restart after a turn that held it;
- a delivery naming a task whose worker is working again (new input from the
  requester's side came in after that report) is refused: its next report
  replaces the old one. A `working=1` report is the exception until it is
  settled: it went out on purpose, past the catch-up turns.

So a report is neither lost to a failed router turn nor relayed twice after one.
The settlement records how (`settled_by`: the tool, or `unrelayed`) and, for a
delivery, its outbox row, which is what `task_list` and `/tasks` show.

**Interim results (opt-in).** With `agents[].taskProgress` on (default `false`;
setup's Other settings, 任务中途进展, shown for an instance on this scheduler),
a worker's interim result can reach the requester before the task's report
(`extensions/task-progress.mjs`). Off, nothing of it exists: `task_report` has
no `public_progress` field (a call with it is refused and told why), the router
has no `send_task_progress`, and workers' briefs say nothing of it. The
router's policy is the same either way, so switching it starts no new session.

- **Worker.** A turn whose round may take an update (below) ends its brief with
  when to file one, at once, before working on: a verified result the requester
  would want now (a finding that changes the answer or the next step, such as a
  wrong premise or a cause confirmed or ruled out; a blocker; a milestone such
  as a pull request opened while its tests run), as
  `task_report(state="progress", public_progress=...)` in one or two plain
  sentences for the chat. Never a plan, the current step, elapsed time or
  "still working". The worker's fixed policy says only that an interim result
  its brief asks for can reach the requester, as the agent passes it on, which
  holds with the switch on or off. The worker gets the same answer whatever
  becomes of its report, so it never paces itself by the gate.
- **Gate.** Per round (one request): the first candidate goes to the router at
  once; a later one waits until 5 minutes after the last one handed over, or
  after the last one sent when that was later, and a newer one replaces the
  one waiting; at most 3 go out; a repeat of the last one handed over in the
  turn is dropped. A candidate counts only while its turn runs, has filed no
  final report, and has read every follow-up to the request; owner input routed
  to the task, a final report, a stop or the end of the turn drops what waits.
  What waits is held in memory; the round's counts and the text of the last
  update sent are kept in `task_rounds`.
- **Router.** A candidate reaches the router as a `[task progress]` inbox item
  with its `progress_id`, how long ago the request was made, how many updates
  went out and the last one's text, and says how to treat it: the one exception
  to saying nothing of substance about a tasked input, so `workers.md` has no
  line for it. The router tells the requester only when its Soul's rules for
  showing work in progress call for it, in its own words, with
  `send_task_progress(progress_id, markdown)`; otherwise it does nothing, and
  the update is gone when the turn ends. An item the router has not taken
  up within 10 minutes, or that a newer candidate or the end of the turn made
  obsolete, is dropped from the inbox; a restart drops them all.
- **Send.** The daemon checks the gate again and sends the text as an interim
  reply to the round's request: in its thread when it has one or one was
  opened on it, text only, no mentions, once per `progress_id` (outbox key). It
  fences and records no decision, never settles the task's report, and a turn
  that held only progress items brings no failure notice when it fails. A send
  whose outcome is unknown counts as sent. Only a text that cannot go out as
  written (too long, a mention) may be fixed and sent again; any other refusal
  says why and is final.

A round may take updates when its request is a person's message the daemon
accepted in a Lark group or direct chat, every input of the task (earlier
rounds included) is in that chat, and the task does not report to the owner
(`task_create` with `report_to_owner: true`, which also keeps the origin chat
silent). The chat's threads have the same members, so an input in another of
them, such as a follow-up under the agent's reply that reopened the task, holds
nothing back; the update still goes to the round's request. An older group task
whose only routing record is a note takes none. Each step is a `task.progress`
activity (forwarded, held, dropped, refused, passed, sent, uncertain, failed,
with a reason), so the console shows what the gate did.

**Progress questions.** "Is mine done?" is answered from `task_list` without new
work: `for_event` with the question's `event=` lists what its sender asked for,
newest first, ended tasks included. In a group that is only what they asked in
that chat; in a direct chat, everything they asked for. A result already sent is
pointed to (when, which message) and its conclusion restated; a draft that was
never sent is sent then. Being the same person is not a routing signal (see the
hint above): it only scopes this lookup.
Settling on "the router turn succeeded" instead would do both: a turn that
skipped a report would bury it, and a turn that relayed it and then failed would
offer it again with nothing to say it was already sent (the outbox key includes
the reply text, so a rewritten reply is a new message).

### Interplay with the Core

- **OnIt.** Whether the router acknowledges a task follows the Soul. An optional
  acknowledgement may use a temporary OnIt. A turn's end
  takes OnIt reactions down except in a scope where a task is still `queued` or
  `running`; the relayed result takes those down.
- **Router tools.** With workers scheduling, each router turn gets six native
  work-tool calls (shell commands, file reads/edits and searches). The shared
  `router-tool-budget.mjs` counter refuses later calls with a pointer to
  `task_create`. Pi uses its `tool_call` handler; Codex, TraeX and Claude Code
  use `PreToolUse` hooks backed by the daemon's authenticated action socket.
  Parallel calls share the budget. Turn completion, failure or cancellation
  resets it; steering new input into an active turn does not. Workers, Core
  MCP tools and transport wrappers do not consume the budget, so routing and
  replying remain available. Codex's hosted web search does not pass through
  PreToolUse and is outside this limit. Pi additionally caps router bash at
  30 seconds and disallows `sleep`; those shell-specific rules remain Pi-only.
- **Restart.** Tasks, inputs and reports are in SQLite. A turn cut by a
  shutdown is not reported; at start its task runs again from the persisted
  request history, told to check what it already did before repeating an outside
  action. Selected final reports still awaiting the inbox are delivered again
  through their idempotent receipt.

The owner sees the tasks with `/tasks` in a direct chat (how many are running,
queued, waiting for a reply and dormant; the tasks with a worker on them, then
the questions waiting, the latest first; recent ended ones; the dormant ones
in one line; slots; whether each result reached the requester). On Lark the
overview is a card (Card JSON 2.0, Lark 7.20 or later): a table per group of
tasks, with the status as a coloured tag, every @ of what people wrote shown
as ＠ (Lark refuses a bot message with an email address in it); elsewhere,
and when Lark refuses the card, it is the text. A group shows by its name
(clipped), a direct chat as `飞书私聊` / `微信私聊` (it has no name). At the
end of the card a dropdown lists every task it shows: choosing one sends that
task's card, exactly as `/tasks t12` would. The choice comes back as a card
callback on a card this daemon registered when it sent it, and runs as that
command only in a direct chat, only `/tasks` and only a task id, with the
owner checks of a typed command and without the model. `/tasks t12` is a card
too: its facts, its requests round by round, the user's additions and extra
context (each with its round, its kind and whether its worker has read it),
its results (one per round, plus any a newer addition superseded) and its
runtime moves; the text says the same. Both cards end with when they were
drawn and a 刷新 button: it runs the `/tasks` (or `/tasks t12`) that drew the
card, as a card callback under the same rules, and redraws that card in place
rather than send a new one, off the queue the Core takes messages in: waiting
on Lark holds up no message. For a few seconds after a click on a card, Lark
refuses an edit of it (230099 with ErrCode 11310 "card action is lock" or 200800
"create universal card fail"): the Core makes the edit again a second later, up
to four tries, for every card it edits. Only the newest press on a card is
drawn: a press made while the card is being drawn takes the place of any still
waiting, and the drawing stops waiting for the card. A press only ever edits
its card. Only when Lark says the card is too old to edit (230031, 14 days) does
the answer go as a new card; a card still busy at the last try is being pressed
again, and any other refusal is logged, with nothing sent. Each press logs what
became of it (`command_card_refresh`). The owner stops a task with
`/tasks stop t12`; `/status` counts the tasks
at work. `/worker` offers the owner worker Runtime, model, effort, fallback and slot settings. The Core answers these without the model. Its overview also lists the configured [worker profiles](#worker-profiles) (marking ones whose files could not load); profiles are edited in the console, not on the card.

A Lark group uses the same task cards. A user must @mention only the bot:
`/tasks` lists tasks whose `origin_chat` is this group, and `/task <id>` opens
one of those tasks. The group cards have no refresh button or task selector;
the owner's direct-chat cards keep their controls. Task stopping and settings
changes remain private. `/task <id>` is also available to the owner in a direct
chat as an alias for `/tasks <id>`. Group `/status` sends the same instance status
card as a direct chat, including runtime and worker information. `/workers` is
removed in both contexts. Group commands are Lark-only and accept user senders;
other bots' messages remain ordinary model input.

Activities: `task.created` (with `parent`), `task.reopened` (round, the
status it had, what it found of its directory and session),
`task.turn_started`, `task.turn_completed` (with usage), `task.reported`,
`task.handed_back`, `task.round_handed_back`, `task.report_unrelayed`,
`task.ended`, `task.dirs_cleaned` (what a sweep deleted and freed),
`task.runtime_switched` (from, to, why, whether a session was handed over).
