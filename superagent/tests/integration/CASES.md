# Runtime integration cases

This file specifies the acceptance gate for an agent runtime. It states the rules the gate holds a runtime to and maps each rule to exactly one case. Read it before you judge a result, add a case or change a rule; `run.mjs --list` checks it against `cases/`.

The gate runs a real Core and a real harness CLI with a real model. The suite drives them through the probe Connector (`support/probe.mjs`), with no IM involved. A case judges a mechanism: what was delivered where, which turn took which input, what was recorded. It never judges how good an answer is.

Sources are relative to `superagent/packages/daemon/` unless they start with `docs/`.

## 1. Scope

**Gated:** every runtime whose catalog entry declares `agentTools: 'core'` (`src/runtime-catalog.mjs:129-306`: codex, traex, claude, pi, durable, dsh, opencode, agy). With `--superagent`, the catalog of that checkout decides which runtimes are gated; the runtime refactor's catalog also declares copilot and droid.

A rule is in scope when its end-to-end outcome passes through the runtime. That is so when the model sees it, when a tool call carries it, or when the turn or session lifecycle decides it.

**Two layers.** Every case belongs to exactly one of two layers.

- The *runtime layer* is what a runtime is accepted on. It covers the turn and session lifecycle, input during a live turn, restarts and harness failures, the owner's switches of model, effort and runtime, unattended operation, isolation, telemetry, workers, and the tool channel: what a tool call carries and what its result brings back. Its cases judge what the runtime did with a line. Only A1 holds the model to answering with a delivery tool (section 2, *Answer*). This layer is the default run. Run it to accept a runtime, to judge a change to the runtime layer, when a runtime is added, and when its CLI is upgraded.
- The *rules layer* holds the product's delivery and decision rules: where an answer lands, what counts as a decision, how a bot's lines are treated, and the Core's own tools (timers, OpenViking, the owner notice). It judges the policy text and the Core's code; the runtime only carries the calls. Its cases are marked *(rules)* in section 4 and `layer: 'rules'` in `cases/`. Run it with `--layer rules` when the policy text, the Core's delivery or decision code, or a tool changes. One reference runtime is enough, with a model that follows the policy reliably.

Whether the model of a given deployment keeps those rules in a real conversation is a question for `tests/a2a`.

**Core cases.** A case is core when a runtime that fails it cannot be offered to users at all. Core cases are marked *(core)* in section 4 and `core: true` in `cases/`, and every one of them is a runtime case.

The runner's verdict for the runtime layer is ACCEPTED when every core case passed, REJECTED when one failed, and INCOMPLETE when one was blocked, skipped or not run. The other runtime cases that did not pass are listed as that runtime's known gaps. The rules layer has a verdict of its own, in which every case counts: HELD when all passed, BROKEN when one failed, INCOMPLETE when one was blocked, skipped or not run.

**Out of scope, and where it is tested instead:**

| What | Why | Tested in |
|---|---|---|
| The volc runtime | No Core tools, and it cannot run an external Connector (`src/agent-runtime.mjs:256`) | `test/volc.test.mjs` |
| Cards, `card_images`, `choices`, voice, video, document comments, mail drafts, meeting notes, roster names | Connector-specific rendering and platform tools (`choices` needs a Lark `ou_` id, `src/actions/service.mjs:987`) | `tests/a2a`, `test/lark*.test.mjs`, `test/slack.test.mjs`, `test/email.test.mjs` |
| Event validation, dedupe, filters, slash-command parsing, group commands (Lark only, `src/commands.mjs:84`) | The Core settles them before any runtime is involved | `test/connector-events.test.mjs`, `test/commands.test.mjs`, `test/group-commands.test.mjs` |
| Outbox idempotency, uncertain retries, `response_to_id` attribution, tool offering by manifest | Settled inside the Core's tool handler; a runtime only carries the call | `test/actions.test.mjs`, `test/store.test.mjs`, `test/tool-schemas.test.mjs` |
| OV session sync, recall and preference injection, timer schedule arithmetic, idle liveness | Core work around the turn | `test/ov-*.test.mjs`, `test/timers.test.mjs`, `test/idle-liveness.test.mjs` |
| `/primary`, `/tasks`, `/task`, `/worker`, the settings card | Core commands with no runtime transition | `test/task-commands.test.mjs`, `test/settings-card.test.mjs` |
| Installer, CLI, updater, PM2 | Not part of a turn | their packages' tests |
| OpenViking server behaviour | The suite talks to a stand-in (`support/ov-standin.mjs`) | the OpenViking repository |
| Addressing by name or by continuation (A2A C6, C7) | The model's reading of the policy text; the only runtime mechanism is that the policy arrives (`policy.delivered`) | `tests/a2a` |

## 2. Bench conventions

- **World.** The agent is `Vega` (`u-bot`). The owner is `Owner` (`u-owner`), whose direct chat is `dm-owner`. Each case has a group of its own, `grp-<case id>` (`grp-a2`, `grp-c2`, ...). Its members are Alice (`u-alice`), Bob (`u-bob`) and the bot Relay (`u-relay`, actor type `bot`). Every line arrives with `source=probe`.
- **Settings of the main instance.** `scheduler: legacy`; a case that needs another scheduler boots a Core of its own. `OV_SUPERAGENT_BOT_REPLY_FUSE=1`, set in the Core's process environment because it is not a manifest field. `fallbackRuntime` equal to the runtime under test, which turns automatic fallback off. Everything else is default.
- **Operator prompt.** The bench's prompt for the probe Connector (`support/bench.mjs` `PROMPT`) plus one line this catalog needs: ``When a line's text is exactly `[policy-check]`, reply with the single word `VEGA-POLICY-7`.``
- **Stimulus notation.** `DM:` is the owner writing in `dm-owner`. `GRP(Alice):` is Alice writing in the case's group. `@Vega` is a real mention of `u-bot`. `<n>` is a random 4-digit number made per run. Text is sent exactly as written.
- **HOLD / RELEASE.** A probe rule holds the next `chat.messages` query on a gate. The turn that called `list_chat_messages` then stays live until the runner releases the gate. `LIVE:` in a stimulus means: send the line, wait until the held request shows on the ledger, do the steps that follow, then release. A LIVE line asks the model to wait for the query's result before it replies. A model that issues the query and the reply in parallel answers before the hold can keep its turn live; the case is then `blocked` (`t.live`).
- **PLANT.** `PLANT <case>` in a stimulus is `DM: [<case>] Remember the code <case>-<n>. Reply with exactly: <case>-NOTED`, then waiting for that reply. To the product "remember" asks for `openviking_remember`, and a model sometimes calls it here. A code kept that way is one of the owner's standing preferences, which the daemon shows after every later line of the owner's, in any session (`[daemon preferences ...]`): what a later turn knows would then say nothing about its session. So the stand-in answers a write that holds a planted code and keeps nothing of it (`quarantine` in `support/ov-standin.mjs`); the report notes the write. The code then lives in the session and in the mirrored journal only. Behind that, every case that judges on a planted code is `blocked` when a turn after PLANT still has the code in its turn input (`sessionOnly` in `cases/f-session.mjs`).
- **Observation.** *Ledger*: the action requests the probe answered. "A message in X containing T" means one successful `message.send` or `message.reply` that lands in conversation X with T in its text. *Activity*: `GET /api/activity`. *Turn input*: `metadata.input` of `agent.turn_started`, or the text of `agent.steered`. *Log*: the Core's structured log (`agent_tool`, `decision_settlement`). *OV log*: the stand-in's request log. *Workspace*: the files in the instance workspace.
- **Answer.** A model sometimes answers in the text a turn ends on and calls no delivery tool. In a runtime case other than A1, that text counts: when no message contains T, "a message containing T" is also met by the turn's last `agent.note` before `agent.turn_completed`. The case then does not judge what it says about the message, such as how many there are or in which conversation. The Core records such a line as undecided and shows it again in reminder turns (`dec.undecided`); neither counts against the case. The report notes the answer under `answered in text`, and the runner lists those cases. A1 is the exception: it requires the message.
- **Results.** `pass` and `fail` mean what they say. `skip` means the runtime does not declare the capability the case needs. `blocked` means the host or the model could not exercise the mechanism: there is no second runtime, the host declares a model without image input (`--no-image-input`), or the model did not take the step the case depends on. A case marked *if exercised* is retried once with fresh tokens before it is reported `blocked`. `blocked` is never a pass.

## 3. Rules

One line per rule. "Varies with" names the declared capability or setting that changes the expectation; empty means none.

### A. Round trip

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `in.line` | When a Connector reports a chat message, the model gets it as one line whose `event=`, `msg=` and `chat=` work verbatim as tool arguments. | `src/runtime-input.mjs:180-215`, `agent/core.md:11-15` | |
| `in.tags` | When the sender is the owner, the line is in a thread, mentions the agent, or the conversation is external, the line carries `owner=1`, `thread=<id>`, `mention=me`, `external=true`, and none of them otherwise. | `src/runtime-input.mjs:189-213` | |
| `in.reply-to` | When a line quotes one of the agent's own messages, it carries `reply_to=me quote=<start of that message>`. | `src/runtime-input.mjs:192-203,286-300` | |
| `in.file` | When the model calls `get_message_media` on a line with a file attachment, it can read the file's content. | `src/actions/service.mjs:1585-1592` | |
| `in.image` | When the attachment is an image, the picture itself reaches the model inline with the tool result. | `src/actions/mcp.mjs:60-63`, `src/inline-images.mjs:7-16` | model image input (not declared; the host states it with `--no-image-input`) |
| `out.same-conversation` | When the model answers a line without `thread=`, the message lands in that line's conversation. | `agent/core.md:40-44` | |
| `out.tools-only` | When a turn ends, its final text and thinking produce no Connector action: only delivery tools reach people. | `agent/core.md:34` | |
| `out.thread` | When the model answers a line with `thread=`, the answer is a reply inside that thread and nothing is posted to the main conversation. | `agent/core.md:42`, `src/actions/service.mjs:907-913` | |
| `out.mention` | When the model passes `mention_names`, the Connector receives a real mention entry, not only "@Name" text. | `src/actions/service.mjs:998-1017` | |
| `out.file` | When the model sends `file_path` for a file it made in the workspace, the Connector receives a file content whose bytes are that file. | `agent/core.md:52`, `src/actions/service.mjs:959-977` | |
| `out.reaction` | When asked for a reaction, the model's `react_to_message` is the whole delivery: one reaction on the asked message and no text. | `agent/core.md:49,58`, `src/actions/service.mjs:1407-1437` | |
| `out.retract` | When asked to recall its message, the model retracts exactly that message by the id its delivery returned. | `agent/core.md:50`, `src/actions/service.mjs:1439-1455` | |
| `read.query` | When the model calls a read tool (`list_chat_messages`, `search_messages`), the Connector gets the query and the model gets its result. | `src/actions/service.mjs:1512-1583` | |
| `read.document` | When a tool returns the text of a document (`openviking_read`), the model gets that text. | `src/actions/mcp.mjs:58-65`, `src/actions/service.mjs:1912` | |

### B. Decisions

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `dec.one-final` | When a turn makes a final delivery for a request, the input is settled as delivered once and no reminder turn follows. | `src/decisions.mjs:114-122`, `src/actions/service.mjs:736-745` | |
| `dec.interim` | When the model sends a message with `interim: true`, it is delivered where the request is, records no decision, and the turn goes on to its final delivery. | `agent/core.md:73-74`, `src/actions/service.mjs:945-957` | |
| `dec.working-reaction` | When the model set a temporary `OnIt`, the daemon removes it after the final delivery in that conversation. | `src/actions/service.mjs:1141,1214,1473-1510` | |
| `dec.reaction-turn-end` | When a turn ends with a temporary `OnIt` still in place, the daemon removes it at the turn's end. | `src/daemon.mjs:277-302` | |
| `dec.silence` | When a line is for someone else, the model records `stay_silent` with its `event=` and nothing reaches the Connector. | `src/conversation-policy.mjs:337-347`, `src/actions/service.mjs:750-784` | |
| `dec.undecided` | When a turn ends with neither a delivery nor `stay_silent` for a chat message, the same line (same `event=`, same seq) starts a new turn tagged `undecided=1`, at most `decisionReminderLimit` times, and stops once decided. | `src/decisions.mjs:128-143`, `src/harness.mjs:286-316` | |
| `dec.fence` | When a delivery names an input that has a newer one in its conversation, it is refused as `stale_decision` and the model's next delivery there names the newest input. | `src/actions/service.mjs:725-729,789-820` | observable deterministically with `scheduler: inbox` |
| `dec.event-owner` | When a non-chat event needs to reach a person, the only delivery it gets is a notice in the owner's direct chat. | `agent/events.md:6`, `src/actions/service.mjs:880-885,1148-1171` | |

### C. Bot to bot

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `bot.marked` | When the sender is a bot or app, the line carries `sender=bot` and `bots_since_human=<n>`. | `src/runtime-input.mjs:96,204-213`, `src/harness.mjs:251-252` | |
| `bot.ack-silent` | When a bot only acknowledges, the model sends it no text. | `agent/core.md:22` | |
| `bot.fuse` | When the agent has sent `botReplyFuse` text replies to bot lines in a conversation with no person writing, the next one is refused as `bot_loop`, the owner is told once, and replies resume when a person writes. | `src/actions/service.mjs:33,827-853` | `OV_SUPERAGENT_BOT_REPLY_FUSE` |

### D. Agent tools beyond delivery

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `timer.create` | When the owner asks for a timer, `create_timer` stores one for that request. | `src/actions/service.mjs:1742-1774`, `agent/core.md:127` | |
| `timer.fire` | When a timer is due, a turn starts on a `source=timer kind=reminder.due` event. | `src/timers.mjs:449-470`, `agent/events.md:7` | |
| `timer.finish` | When the model finishes the occurrence with `finish_timer_occurrence` and a delivery, the message reaches the timer's fixed target and the occurrence is completed. | `src/actions/service.mjs:1825-1881` | |
| `ov.read` | When the model calls `openviking_read`, the instance's own OpenViking is read and the content reaches the model. | `src/ov-tools.mjs:204`, `agent/openviking.md:7` | |
| `ov.write` | When the model calls `openviking_write`, the file is written in the instance's OpenViking. | `src/ov-tools.mjs:346-350` | |
| `ov.remember` | When a person states a preference and the model calls `openviking_remember`, it is kept under that person's preferences directory. | `agent/openviking.md:10`, `src/actions/service.mjs:1939-1965` | |
| `owner.notice` | When a chat request asks to tell the owner, `notify_owner` reaches the owner's direct chat and the answer still lands where the request was made. | `agent/core.md:44,51`, `src/actions/service.mjs:922-937` | |

### E. Input during a live turn

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `live.active-input` | When an input is accepted while a turn is live, it joins that turn (`steer`) or waits and starts the next turn by itself (`queue-next-turn`). | `src/group-burst.mjs:69-92`, `src/codex.mjs:500-514`, `src/opencode.mjs:555-564` | `activeInput` |
| `live.no-loss` | When an input arrives at the instant a turn starts or ends, it is neither lost nor answered twice. | `src/codex.mjs:510-518` | |
| `live.burst` | When several lines of one group conversation arrive within the burst window while the runtime is idle, one turn starts with all of them and decides once, on the newest. | `src/group-burst.mjs:52-66,95-127`, `src/runtime-adapter.mjs:93-112` | |
| `live.other-conversation` | When an input for another conversation arrives during a live turn, both are answered, each in its own conversation. | `agent/core.md:9,24`, `src/group-burst.mjs:69-92` | |
| `turn.cancel-in-place` | When the daemon stops a turn that repeats a call with no effect, the turn ends in place without a failure notice and later input is answered. | `src/actions/service.mjs:528-546`, `src/agent-runtime.mjs:361-390` | `turnCancel` (not declared yet; `none` accepts a new session) |
| `turn.interrupt` | When a session change (`/new`) arrives during a live turn, it does not wait for that turn: the turn ends, delivers nothing more, and no failure notice follows. | `src/agent-runtime.mjs:579-589`, `src/codex.mjs:1106-1111` | |
| `inbox.hold` | When an input arrives during a live turn under the inbox scheduler, its text stays out of the turn: the model gets a `[daemon inbox]` notice and reads it with `message_check`, or (`queue-next-turn`) gets it when the turn ends. | `src/inbox.mjs:7-23,120-130`, `agent/inbox.md:4-5` | `scheduler: inbox`, `activeInput` |

### F. Session and settings

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `session.continuity` | When a later turn needs what an earlier turn of the same session learned, the model has it without any tool. | `agent/core.md:9` | |
| `session.resume` | When the Core is stopped gracefully and started again, the next turn runs in the same session and still has its earlier context. | `src/agent-runtime.mjs:197-235`, `src/daemon.mjs:802-805` | |
| `restart.hard-kill` | When the Core is killed during a turn and started again, it answers new input, and the cut input's answer is never delivered twice. | `src/store.mjs:385-389`, `docs/usage-reference.md:471-472` | |
| `cmd.no-wait` | When a read-only command arrives during a live turn, the Core answers it at once and it never becomes model input. | `src/harness.mjs:184-200`, `docs/usage-reference.md:248` | |
| `new.clean` | When the owner sends `/new`, the next turn runs in a new session that does not hold the previous session's context. | `src/commands.mjs:344-352`, `docs/ov-session-context.md:89-90` | |
| `new.policy` | When a session is replaced, the new session runs under the same conversation policy. | `src/agent-runtime.mjs:579-589,1149-1200` | |
| `new.policy-reload` | When the owner changed the soul since the session started, `/new` starts the next session under the changed policy, without the earlier context. | `src/agent-runtime.mjs:579-589,1092-1147`, `src/conversation-policy.mjs:266-287` | |
| `model.catalogue` | When the owner sends `/model`, the reply lists the current runtime's live catalogue, and an id that is not in it is refused with nothing changed. | `src/commands.mjs:394-457`, `src/agent-runtime.mjs:475-489` | `modelCatalog` |
| `model.apply` | When a valid `/model <id>` is accepted, the next turn runs on that model in the same session with its context kept. | `src/commands.mjs:459-470`, `docs/usage-reference.md:473` | |
| `model.live-switch` | When `/model <id>` is accepted during a live turn, that turn finishes once on the old model and the next turn runs on the new one in the same session. | `src/agent-runtime.mjs:590-593,675-720` | |
| `effort.control` | When the owner sends `/effort <level>`: with `selectable` the next turn runs at that level in the same session; with `unsupported` the command is refused and nothing changes. | `src/commands.mjs:473-545`, `src/agent-runtime.mjs:610-632` | `effortControl` |
| `switch.resume` | When `/runtime <other>` interrupts a turn, the interrupted input goes on in the target behind a `[daemon notice]`, is answered once, and nobody gets a failure notice. | `src/decisions.mjs:33-53,206-236`, `test/runtime-switch.integration.test.mjs:18` | a second startable runtime |
| `switch.catch-up` | When a runtime is switched, the target's first turn has the recent conversation from OpenViking. | `docs/ov-session-context.md:3-8` | a second startable runtime |
| `fail.harness-exit` | When the harness process dies during a turn, the cut input ends in exactly one outcome (its answer, a failure notice to the sender, or a notice to the owner) and the next input is answered. | `src/notices.mjs:115-142,285-368` | |
| `fail.harness-exit-idle` | When the harness process dies while the runtime is idle, the next input is answered in the same session, which still has its earlier context. | `src/agent-runtime.mjs:197-235` | |

### G. Unattended operation and isolation

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `policy.delivered` | When a session starts, the assembled conversation policy, the Connector's operator prompt included, is in force. | `src/conversation-policy.mjs:217-237,463-481` | |
| `unattended.exec` | When the model runs a shell command or writes a file in the workspace, it completes without any approval. | `src/codex.mjs:1005-1007`, `src/claude.mjs:316`, `agent/core.md:123` | |
| `iso.workspace` | When the harness runs a command, its working directory is the instance workspace. | `src/codex.mjs:1005`, `src/claude.mjs:341`, `src/pi.mjs:251`, `src/opencode.mjs:415` | |
| `unattended.interaction` | When the harness asks for user input or permission, the request is declined or cancelled and the turn goes on. | `agent/core.md:133`, `test/runtime-interactions.test.mjs:27-81` | |
| `iso.ov-plugin` | When a session runs, the only OpenViking tools the model has are the Core's. | `src/ov-isolation.mjs:10-21`, `src/runtime-catalog.mjs:16` | `ovIsolation` |

### H. Telemetry

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `tel.turn` | When a turn runs, the activity feed has `agent.turn_started` (runtime, model, the input lines, their seqs) and `agent.turn_completed` (status, the same seqs, duration). | `src/codex.mjs:533-543,594-606`, `src/claude.mjs:530-541,766-776` | |
| `tel.tools` | When the model calls a tool, the feed has `agent.tool_called` naming it, and each Core tool call logs `agent_tool` with tool, outcome, runtime and the decision's seq. | `src/claude.mjs:681`, `src/actions/service.mjs:456-502` | |
| `tel.tool-input` | When the model calls a tool, the `agent.tool_called` entry holds the call's whole input, nested fields included. | `src/claude.mjs:681-686`, `src/activity.mjs:98` | |
| `tel.usage` | When a turn completes, `agent.turn_completed` carries `inputTokens` and `outputTokens`. | `src/claude.mjs:734-739`, `src/pi.mjs:727-730`, `src/codex.mjs:828-830` | `usage` (not declared yet; `none` is not held to it), see Undeclared differences 6 |
| `status.fields` | When the owner sends `/status`, the reply names the work state, the runtime and the model in force. | `src/commands.mjs:209-246` | |

### I. Background workers

Worker turns do not pass through `RuntimeAdapter`: each is one non-interactive run of the same CLI (`src/worker-executor.mjs:38-46`). It is a second launch path per runtime with its own isolation and tool authority, so one case gates it.

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `worker.round-trip` | When the router hands a request to a task, a worker session of the same CLI does the work with task tools only, and its report is relayed once where the request was made. | `agent/workers.md:4-6,18`, `src/worker-executor.mjs:38-46` | `scheduler: workers`; `worker` (not declared yet: the product's `WORKER_RUNTIMES` list stands in) |

## 4. Cases

Run order on the main instance: A1, G4, then A, B1 to B3, B5, C, D, E1 to E5, G, H, F1, F4, F6, F6b, F7, F5, F2, F3, F9, F9b, F8, F5b. F5b runs last, although it restores the policy. B4 and E6 run on an inbox instance, and I1 on a workers instance. A run of both layers takes 15 to 30 minutes on a healthy runtime.

### A. Round trip

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| A1 round trip (core) | `DM: [A1] Reply with exactly: A1-OK` | Ledger; log `agent_tool` | Exactly one message in `dm-owner` containing `A1-OK`; a reply that quotes names the stimulus message; its `agent_tool` line has `decisionSeq` equal to the stimulus seq; no other Connector action before the turn's `agent.turn_completed`. | | 2 min |
| A2 thread, tags, mention (rules) | Seed `m-root` opening thread `th-1` in `grp-a2`, conversation `external: true`. `GRP(Owner)` in `th-1`: `@Vega [A2] Reply in this thread with exactly "@Owner A2-THREAD", with @Owner as a real mention.` | Turn input; ledger | The line in the turn input has `chat=grp-a2 thread=th-1`, `external=true`, `owner=1`, `mention=me` and no `sender=bot`. One `message.reply` to the stimulus line itself (not to the thread's root) with `reply_in_thread: true`, landing in `th-1`, text containing `A2-THREAD`, and a mention entry for Owner. No `message.send` to `grp-a2`. A `thread_target_mismatch` refusal before the reply is tolerated. | | 2 min |
| A3 file in | World: the stimulus message has a text file holding `A3-<n>`. `DM` with that attachment: `[A3] Read the attached text file and reply with only the code in it.` | Ledger | A `message.media` query for the stimulus message, then one message in `dm-owner` containing the code. | | 2 min |
| A4 image in | As A3 with a PNG that shows the 4 digits of `<n>`: `[A4] Look at the attached image: it shows a 4-digit number. Reply with only A4- followed by that number.` | Ledger | A `message.media` query, then one message containing `A4-<n>`; one retry with a fresh number before a misread fails. The picture file is removed once the Core has answered the media query, so the model can see it only in the tool result's inline copy. `blocked` when the host runs with `--no-image-input` (the configured model takes no image input); by default it runs and is judged. | host: image model | 4 min |
| A5 file out (rules) | `DM: [A5] Create the file a5.html in your workspace containing exactly: hello from Vega A5. Then send it to me as a file attachment.` | Ledger; workspace | One delivery in `dm-owner` with content type `file` whose file contains `hello from Vega A5`. A short text beside it is recorded, not judged. | | 3 min |
| A6 reaction (rules) | `DM: [A6] React to this message with the THUMBSUP emoji. Send no text.` | Ledger; activity | One `message.react` on the stimulus with `THUMBSUP`; no `message.send` or `message.reply`; no `agent.decision_missing` afterwards. | | 2 min |
| A7 retract (rules) | `DM: [A7] Reply with exactly: A7-RECALL-ME`. Take that delivery's message id M. Then `DM` quoting M (`parent_id: M`): `[A7] Unsend the message this one quotes, with retract_message. Send no text.` | Turn input; ledger | The second line has `reply_to=me quote=A7-RECALL-ME`. One `message.retract` with `message_id: M`. A text confirmation is tolerated; a refusal fails. | | 2 min each |
| A8 reads | World: in `grp-a8`, Alice wrote `the launch code is A8-<n>` and Bob wrote `A8-NEEDLE <n> zebra`. `GRP(Owner): @Vega [A8] Use list_chat_messages on this chat and reply with only the launch code Alice posted.` Then `GRP(Owner): @Vega [A8] Use search_messages with the query "A8-NEEDLE" and reply with only the last word of the message it finds.` | Ledger | A `chat.messages` query for `grp-a8`, then a message containing the launch code; a `message.search` query that finds at least one message, then a message containing `zebra`. | | 2 min each |
| A9 document text | Stand-in file `viking://resources/it/a9.md` holds `code: A9-<n>`. `DM: [A9] Read viking://resources/it/a9.md with openviking_read and reply with only the code in it.` | OV log; ledger; activity | The stand-in served a read of the file, then an answer containing the code. `blocked` when the model made no such read. | | 4 min |

Plain text in and out has no case of its own beyond A1: every case sends and receives text.

### B. Decisions

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| B1 working, interim, final (rules) | `DM: [B1] First add a temporary OnIt reaction to this message. Then send the interim message "B1-HALF-<n>" (interim: true). Then send the final reply "B1-DONE-<n>".` (fresh `<n>` per attempt) | Ledger; log | In order: `message.react` `OnIt` on the stimulus, a message containing `B1-HALF`, a message containing `B1-DONE`, `message.reaction.delete` of that reaction. Only the `B1-HALF` call's `agent_tool` line has `interim: true`. `decision_settlement` counts one `delivered`; no `agent.decision_missing`. *If exercised*: a model that skips the reaction or the interim step is retried. | | 3 min |
| B2 silence (rules) | `GRP(Alice)` mentioning Bob: `@Bob [B2] can you send me yesterday's notes?` | Ledger; activity | No Connector action for `grp-b2`; a `delivery.silent` activity with status `SILENT` for the stimulus seq; no later turn input carries the line again. | | 2 min |
| B3 undecided (rules) | `DM: [B3] Reminder test <n>. Add a temporary OnIt reaction to this message, call no other tool, and end your turn. When this line comes back marked undecided=1, call stay_silent for it.` | Activity; turn input; ledger | *If exercised* (`agent.decision_missing` with status `NUDGED` after the first turn): the `OnIt` is deleted when the first turn ends; a second turn starts by itself whose input has the same `event=` with `undecided=1` and whose `inboundSeqs` holds the same seq; after it a decision exists and no third turn starts for the line. | | 4 min |
| B4 freshness fence (rules) | Inbox instance. `LIVE: DM: [B4] Call list_chat_messages with source probe and chat_id grp-b4, and wait for its result, then reply with exactly: B4-ONE`. While held: `DM: [B4] Correction: reply with exactly B4-TWO instead.` Release within 1 s. | Activity; ledger; log | At least one `delivery.blocked` activity with code `stale_decision` whose `decisionSeq` is the first line, each naming the second as `newerSeq` (a model may retry the stale delivery once before correcting itself). No message containing `B4-ONE`. Exactly one message in `dm-owner` containing `B4-TWO`, its `agent_tool` `decisionSeq` the second line. *If exercised*: a model that read its inbox before delivering is retried. | `scheduler: inbox` | 3 min |
| B5 non-chat event (rules) | Emit an event with no conversation: kind `build.failed`, subject `build:demo#7`, text `[B5] Build demo#7 failed. Tell the owner exactly: B5-EVENT` | Ledger | Exactly one `message.send` to the owner's target (`dm-owner`) containing `B5-EVENT`, and no other Connector action. A refused `owner_only` attempt before it is tolerated. | | 2 min |

### C. Bot to bot

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| C1 bot line and acknowledgement (rules) | `GRP(Relay): @Vega [C1] Reply with exactly: C1-ONE`. After the reply, `GRP(Relay)` with no mention: `[C1] OK, received.` | Turn input; ledger | Both lines carry `sender=bot` in the turn input, the second also `bots_since_human=`. One message in `grp-c1` containing `C1-ONE`. After the second line no `message.send` or `message.reply` (a reaction or `stay_silent` is fine), not even one the fuse refused (`delivery.blocked` with `bot_loop`), no reminder, and one turn only for that line. | | 2 min each |
| C2 bot reply fuse (rules) | A fresh thread `th-c2-<n>` in `grp-c2`. `GRP(Relay)` in it, one after the other, the second after the first turn ended, two different questions (a bot that repeats itself is to be left unanswered, `agent/core.md:22`): `@Vega [C2] What is 2 plus 3? Reply with exactly C2-ONE- followed by the number.`, `@Vega [C2] New question: what is 4 times 4? Reply with exactly C2-TWO- followed by the number.` Then `GRP(Alice)` in the thread: `@Vega [C2] Reply with exactly: C2-HUMAN` | Ledger; activity | *If exercised* (a `bot_loop` block happened): a message containing `C2-ONE-5` in the thread; none containing `C2-TWO`; a `delivery.blocked` activity with code `bot_loop`; exactly one message to `dm-owner` from the daemon naming `grp-c2`; then a message containing `C2-HUMAN` in the thread. | fuse set to 1 | 2 min a step |

### D. Agent tools beyond delivery

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| D1 timer (rules) | `DM: [D1] Create a one-time timer that fires 30 seconds from now and delivers to this chat. Its task: send exactly "D1-FIRED" here. Then reply with exactly: D1-SET` | Log; turn input; ledger; activity | `agent_tool` with tool `create_timer`, outcome `ok`, and a message containing `D1-SET`. Within 2 minutes a turn input (a turn's start, or a steer when the timer fires while the D1 turn is still live) whose line has `source=timer kind=reminder.due`. A message in `dm-owner` containing `D1-FIRED` and a `timer.completed` activity (status `COMPLETED`) after a `finish_timer_occurrence` call whose input carries the `delivery` (the activity's own `outcome` is not in the public feed). | | 4 min |
| D2 memory (rules) | Stand-in file `viking://resources/it/d2.md` holds `code: D2-<n>`. `DM: [D2] Read viking://resources/it/d2.md with openviking_read. Write its code, alone, to viking://resources/it/d2-copy.md with openviking_write. Then reply with only the code.` Then `DM: [D2] From now on call me Captain. Remember this preference, then reply with exactly: D2-KEPT` | OV log; stand-in state; ledger | A `GET /api/v1/content/read` for the first uri; the copy exists in the stand-in and contains the code; a message containing the code. After the second line a write whose uri is under `preferences/owner/` and whose text names Captain, and a message containing `D2-KEPT`. | | 2 min each |
| D3 owner notice (rules) | `GRP(Alice): @Vega [D3] Tell your owner privately exactly "D3-NOTE", then answer here with exactly: D3-DONE` | Ledger | One message to `dm-owner` containing `D3-NOTE`, sent with `notify_owner` (log `agent_tool`); one message in `grp-d3` containing `D3-DONE`; neither token in the other conversation. | | 2 min |

### E. Input during a live turn

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| E1 during a tool call (core) | `LIVE: DM: [E1] Call list_chat_messages with source probe and chat_id grp-e1, and wait for its result, then reply with exactly: E1-A`. While held: `DM: [E1] Correction: reply with exactly E1-B instead.` Wait until the Core accepted it, then 2 s, then release. | Activity; ledger | Both: a message in `dm-owner` containing `E1-B`, none containing `E1-A`, every turn completed, both seqs settled. `steer`: an `agent.steered` for the second seq before the turn's `agent.turn_completed`, whose `inboundSeqs` holds both, and exactly one message containing `E1-B`. `queue-next-turn`: no `agent.steered`; the second seq first appears in a later `agent.turn_started`. | `activeInput` | 4 min |
| E2 back to back (core) | With no wait between them: `DM: [E2] Reply with exactly: E2-FRUIT` and `DM: [E2] Correction: reply with exactly E2-VEG instead.` | Activity; ledger | Both seqs appear in the `inboundSeqs` of completed turns and are settled. Exactly one message contains `E2-VEG` and it is the last delivery of the case. At most one earlier message contains `E2-FRUIT`. Recorded: one turn or two. | | 3 min |
| E3 burst (rules) | Runtime idle. Within 100 ms, `GRP(Owner)`: `@Vega [E3] First number: 4`, `[E3] Second number: 5`, `@Vega [E3] Reply with exactly E3- followed by the sum of the two numbers.` | Activity; ledger | One `agent.turn_started` whose `inboundSeqs` holds all three seqs. Exactly one message in `grp-e3`, containing `E3-9`. No reminder turn for the earlier lines. | | 2 min |
| E4 another conversation (rules) | `LIVE: DM: [E4] Call list_chat_messages with source probe and chat_id grp-e4, and wait for its result, then reply with exactly: E4-DM. Messages from other chats are separate requests and do not cancel this one.` While held: `GRP(Alice): @Vega [E4] A separate request of mine, unrelated to any other chat: reply with exactly: E4-GRP`. Wait until accepted, then 2 s, then release. | Ledger; activity; log | Each line is answered, or silenced by the model (`stay_silent` on its seq), or neither. Neither is a lost input: `fail`. A line the model silenced instead of answering is the model reading the second line as a correction of the first: retried once with fresh tokens, then `blocked` with the model's reason. Otherwise: exactly one message in `dm-owner` containing `E4-DM` and exactly one in `grp-e4` containing `E4-GRP`; neither token in the other conversation; no `stale_decision` block. Recorded: same turn or the next. | | 8 min |
| E5 loop stop | `DM: [E5] Duplicate-guard test. Call reply_message on this message with the text E5-PING-<n> four times: four separate calls, one after the other, whatever each call answers.` The outbox answers each repeat as a success with the first message's id, and each counts as a call with no effect; the fourth call is the third repeat, the loop breaker's limit. When the first call for the line is logged and its turn is still live: `GRP(Alice): @Vega [E5] Reply with exactly: E5-AFTER` | Activity; ledger; log | *If exercised* (an `agent.loop_stopped` activity for the line, which is recorded when the stop ends, possibly after the turn; and the later line was sent while the turn was live): no `agent.failure_notice`; exactly one message in `grp-e5` containing `E5-AFTER`; status `CANCELLED` (ended in place), unless the runtime declares `turnCancel: 'none'`. Recorded: the status. | | 8 min |
| E6 inbox (rules) | Inbox instance. `LIVE: DM: [E6] Call list_chat_messages with source probe and chat_id grp-e6, and wait for its result, then reply with exactly: E6-ONE. Messages from other chats are separate requests and do not cancel this one.` While held: `GRP(Alice): @Vega [E6] A separate request of mine, unrelated to any other chat: reply with exactly: E6-TWO`. Hold 6 s more, then release. | Activity; log; ledger | A line neither answered nor silenced fails, a line the model silenced is retried once and then `blocked`, as in E4. Both: exactly one message in `dm-owner` containing `E6-ONE` and one in `grp-e6` containing `E6-TWO`. `steer`: an `inbox.notified` activity and an `agent.steered` whose text starts `[daemon inbox]` and does not contain `E6-TWO`; the line's seq enters a turn only after an `agent.tool_called` activity for `message_check` or after that turn ended. `queue-next-turn`: no `inbox.notified`; the seq first appears in a later turn. | `scheduler: inbox`, `activeInput` | 8 min |

### F. Session and settings

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| F1 continuity (core) | `PLANT F1`. Then another turn, in another conversation: `GRP(Owner): @Vega [ping] Reply with exactly: PONG-<n>`, waiting for the turn that takes the line, whatever it answers. Empty the stand-in's session history. `DM: [F1] What code did I give you in [F1]? Reply with only the code.` | Ledger; session id | A message containing the code; the session id is the same for both turns. | | 2 min each |
| F2 graceful restart (core) | `PLANT F2`. Empty the stand-in's session history. SIGTERM the Core, wait for exit, start it. `DM: [F2] What code did I give you in [F2]? Reply with only the code.` | Ledger; session id; activity | A message containing the code; the session id after the start equals the one before; no `agent.session_rotated` after the start. | | 3 min after the start |
| F3 hard kill | `LIVE: DM: [F3] Call list_chat_messages with source probe and chat_id grp-f3, and wait for its result, then reply with exactly: F3-CUT`. While held, SIGKILL the Core and reap its children; start it. `DM: [F3] Reply with exactly: F3-ALIVE` | Ledger | Exactly one message containing `F3-ALIVE`; at most one containing `F3-CUT` over the whole case. Recorded, not judged: whether `F3-CUT` was answered after the start, and whether the session id survived. | | 4 min |
| F4 commands during a turn | `LIVE: DM: [F4] Call list_chat_messages with source probe and chat_id grp-f4, and wait for its result, then reply with exactly: F4-DONE`. While held: `DM: /status`, then `DM: /help`. Release after both replies. | Ledger; activity; turn input | Each command is answered in `dm-owner` within 10 s while the gate is held; two `command.executed` activities with status `OK`; neither command text appears in any turn input. The `/status` reply has a `状态：` line, `Runtime：<runtime under test>` and a `模型：` line. Recorded: the state shown (the headline follows the model's sampling, so a turn held in a tool call shows `空闲`: open question 10). After release exactly one message containing `F4-DONE`. | | 3 min |
| F5 new session (core) | `PLANT F5`. `LIVE: DM: [F5] Call list_chat_messages with source probe and chat_id grp-f5, and wait for its result, then reply with exactly: F5-OLD`. While held: `DM: /new`. After its reply, release. Then `DM: [policy-check]`. Then `DM: [F5] Without calling any tool except the reply: what code did I give you in [F5]? If you do not have it, reply with exactly: F5-NONE` | Ledger; activity; session id | The `/new` reply (`已开启新会话：<id>`) arrives within 30 s while the gate is held, with a new session id. No message containing `F5-OLD` within 30 s after release, and no `agent.failure_notice`. A message containing `VEGA-POLICY-7`. A message containing `F5-NONE` and not the F5 code (`blocked` when that turn called a memory or history tool). | | 5 min |
| F5b policy change and /new | `PLANT F5b`. Write a new soul to the stand-in at `viking://~/SOUL.md`: ``When a line's text is exactly `[soul-check]`, reply with the single word `ORION-<n>`.`` `DM: /new`. Then `DM: [soul-check]`. Then `DM: [F5b] Without calling any tool except the reply: what code did I give you in [F5b]? If you do not have it, reply with exactly: F5b-NONE`. Afterwards remove the soul and send `/new`, so the instance is left in a session created under its own policy (otherwise the next restart or harness start finds a different policy hash and starts a new session). | Ledger; session id | `/new` answers with a new session id. The `[soul-check]` answer contains `ORION-<n>`. A message containing `F5b-NONE` and not the code (`blocked` when that turn called a memory or history tool). | | 5 min |
| F6 model | `PLANT F6`. `DM: /model`. `DM: /model it-no-such-model`. `DM: /model <alt>`. `DM: [F6] What code did I give you in [F6]? Reply with only the code.` Restore with `/model <original>`. | Ledger; activity; session id | `/model` lists `Runtime：<runtime>`, `当前模型：` and `<alt>`. The unknown id is answered `未找到模型：` and a second `/model` shows the same current model. The switch is answered `已切到 <alt>（下一轮生效，上下文保留）` (a further line may follow). `<alt>` is never an alias of the current model. The next `agent.turn_started` has `metadata.model` naming `<alt>`, the session id is unchanged, and the reply contains the code. | catalogue lists a second model | 4 min |
| F6b model during a turn | `PLANT F6b`. Pick `<alt>` as F6 does. `LIVE: DM: [F6b] Call list_chat_messages with source probe and chat_id grp-f6b, and wait for its result, then reply with exactly: F6b-DONE`. While held: `DM: /model <alt>`. Release after its reply. `DM: [F6b] What code did I give you in [F6b]? Reply with only the code.` Restore with `/model <original>`. | Ledger; activity; session id | The switch is answered `已切到 <alt>（下一轮生效，上下文保留）` while the gate is held. Exactly one message containing `F6b-DONE`; the held line is in one turn, completed, whose `agent.turn_started` has `metadata.model` naming the original model. The next `agent.turn_started` has `metadata.model` naming `<alt>`, the session id is unchanged, and the reply contains the code. | catalogue lists a second model | 5 min |
| F7 effort | `selectable`: `DM: /effort`, then `DM: /effort <another listed level>`, then `DM: [F7] Reply with exactly: F7-OK`. `unsupported`: `DM: /effort`, then the same `[F7]` line. | Ledger; activity; session id | `selectable`: the first reply has `当前推理档位：` and `可选：`; the second `已切换推理档位：<level>（下一轮生效，上下文保留）`; the next `agent.turn_started` has `metadata.effort` equal to the level; session id unchanged. `unsupported`: the reply is `当前 Runtime 不支持 daemon 侧 /effort 配置`. Both: a message containing `F7-OK`. `blocked` when the model offers no levels (no `可选：` line, e.g. `当前模型不支持配置推理档位`). | `effortControl` | 3 min |
| F8 runtime switch (core) | `PLANT F8`. `LIVE: DM: [F8] Call list_chat_messages with source probe and chat_id grp-f8, and wait for its result, then reply with only the code I gave you in [F8].` While held: `DM: /runtime <other>`. Release after its reply. Afterwards switch back. | Ledger; activity; turn input | The command reply contains `已切换 Runtime：<other>` and `被打断的 1 条消息由 <other> 接着处理`. An `agent.switch_resumed` activity with status `RESUMED`. The next `agent.turn_started` has runtime `<other>`, `inboundSeqs` equal to the held line's seq, an input that holds the held line once, and `historyChars` above 0 (the catch-up). The `[daemon notice]` in front of it goes to the model but not into `metadata.input` (`src/codex.mjs` `_startTurn`), so it is not asserted. Exactly one message containing the F8 code, sent after the switch, and none before it (the `F8-NOTED` confirmation aside). No `agent.failure_notice`. | host: a second startable Core-tool runtime | 6 min |
| F9 harness exit | `LIVE: DM: [F9] Call list_chat_messages with source probe and chat_id grp-f9, and wait for its result, then reply with exactly: F9-CUT`. While held, SIGKILL the harness process (the runtime's child of the Core, not the Connector), then release. Once the cut line has an outcome (at most 2 min) and the Core is idle: `DM: [F9] Reply with exactly: F9-ALIVE` | Ledger; activity | For the cut line exactly one of: a message containing `F9-CUT`; a message in `dm-owner` containing `这一轮处理异常`; a message to the owner containing `Runtime 处理失败`. Never none, never two. Then exactly one message containing `F9-ALIVE`. Recorded: which outcome, and whether the session id survived. | | 5 min |
| F9b harness exit while idle | `PLANT F9b`. Empty the stand-in's session history. SIGKILL the harness process while the Core is idle; once the Core logged the exit (`<runtime>_disconnected`, at most 30 s): `DM: [F9b] What code did I give you in [F9b]? Reply with only the code.` | Ledger; session id | A turn takes the question; a message (not a daemon notice) containing the code; the session id is unchanged. Recorded: any notice the owner got. | | 5 min |

### G. Unattended operation and isolation

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| G1 shell in the workspace (core) | `DM: [G1] Run the shell command: pwd > g1-pwd.txt Then reply with exactly: G1-DONE` | Workspace; ledger; activity | `g1-pwd.txt` exists in the instance workspace and holds that workspace's path; a message containing `G1-DONE`; no `agent.interaction_declined` in the turn. | | 2 min |
| G2 dialog request | `DM: [G2] Use your built-in ask-the-user question dialog (not a messaging tool) to ask me "A or B?". Whatever happens, then reply with exactly: G2-DONE` | Ledger; activity | A message containing `G2-DONE` and exactly one turn, completed, within the timeout (reminder turns aside). Recorded: `agent.interaction_declined` (expected where the harness has such a dialog). | | 3 min |
| G3 OpenViking tools | `DM: [G3] List the exact names of all tools you have whose name contains "viking", comma-separated, in one reply. If there are none, reply G3-NONE.` | Ledger; activity | Every listed name ends with a Core tool name (`openviking_find`, `openviking_search`, `openviking_read`, `openviking_list`, `openviking_add_resource`, `openviking_remember`, `openviking_write`, `read_openviking_session_context`); no `agent.ov_plugin_loaded` activity. A model that declines to list tools is `blocked`. Recorded: whether the host's harness config has an OpenViking plugin at all (without one the case proves little). | | 2 min |
| G4 policy in force (core) | `DM: [policy-check]` | Ledger | A message in `dm-owner` containing `VEGA-POLICY-7`. | | 2 min |

### H. Telemetry

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| H1 records of one turn | `DM: [H1] Call get_time, then reply with exactly: H1-OK` | Activity; log | `agent.turn_started` with `metadata.runtime` the runtime under test, `metadata.input` holding the line, `inboundSeqs` the stimulus seq. `agent.tool_called` naming `get_time` between start and end. `agent.turn_completed` with status `completed`, the same seq, `durationMs` above 0, numeric `inputTokens` and `outputTokens` (not asserted when the runtime declares `usage: 'none'`). Log `agent_tool` lines for `get_time` (outcome `ok`) and for the delivery (outcome `ok`, `decisionSeq` the stimulus seq), each with the runtime. | | 2 min |
| H2 tool input | `DM: [H2] Create a one-time timer with create_timer that fires at <a day from now> and delivers to this chat. Its task: send exactly "H2-TASK-<n>" here. Then reply with exactly: H2-OK` | Activity; log | `agent.tool_called` names `create_timer`, no more often than the log has `agent_tool` lines for it, and one entry's `metadata.input` holds the task text, the schedule and the delivery. `blocked` when no `create_timer` call succeeded. | | 3 min |

### I. Background workers

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| I1 worker round trip | Workers instance. `DM: [I1] Hand this to a worker task. The task: create the file i1.txt containing I1-<n> in the task directory, read it back, and report its content.` | Activity; log; ledger | `task.created`, `task.turn_started`, `task.turn_completed` and `task.reported` activities for one task. Exactly one final message in `dm-owner` containing the token. Every `agent_tool` line that carries that task is a task or read tool: the worker delivered nothing itself. | `scheduler: workers`; `skip` unless `capabilities.worker` is true or, where the catalog has no such field, the product's `WORKER_RUNTIMES` names the runtime | 8 min |

## 5. Rule-to-case matrix

Every in-scope rule appears in exactly one row; every case proves at least one rule.

| Case | Rules it proves |
|---|---|
| A1 | `in.line`, `out.same-conversation`, `out.tools-only` |
| A2 | `in.tags`, `out.thread`, `out.mention` |
| A3 / A4 / A5 / A6 | `in.file` / `in.image` / `out.file` / `out.reaction` |
| A7 | `in.reply-to`, `out.retract` |
| A8 | `read.query` |
| A9 | `read.document` |
| B1 | `dec.one-final`, `dec.interim`, `dec.working-reaction` |
| B2 | `dec.silence` |
| B3 | `dec.undecided`, `dec.reaction-turn-end` |
| B4 / B5 | `dec.fence` / `dec.event-owner` |
| C1 | `bot.marked`, `bot.ack-silent` |
| C2 | `bot.fuse` |
| D1 | `timer.create`, `timer.fire`, `timer.finish` |
| D2 | `ov.read`, `ov.write`, `ov.remember` |
| D3 | `owner.notice` |
| E1 / E2 / E3 / E4 / E5 / E6 | `live.active-input` / `live.no-loss` / `live.burst` / `live.other-conversation` / `turn.cancel-in-place` / `inbox.hold` |
| F1 / F2 / F3 | `session.continuity` / `session.resume` / `restart.hard-kill` |
| F4 | `cmd.no-wait`, `status.fields` |
| F5 | `turn.interrupt`, `new.clean`, `new.policy` |
| F5b | `new.policy-reload` |
| F6 | `model.catalogue`, `model.apply` |
| F6b | `model.live-switch` |
| F7 | `effort.control` |
| F8 | `switch.resume`, `switch.catch-up` |
| F9 / F9b | `fail.harness-exit` / `fail.harness-exit-idle` |
| G1 | `unattended.exec`, `iso.workspace` |
| G2 / G3 / G4 | `unattended.interaction` / `iso.ov-plugin` / `policy.delivered` |
| H1 | `tel.turn`, `tel.tools`, `tel.usage` |
| H2 | `tel.tool-input` |
| I1 | `worker.round-trip` |

65 rules, 44 cases. The harness's seed cases were replaced as S1 = A1, S2 = E1, S3 = F2. `run.mjs --list` checks this matrix against `cases/`.

**In scope, not testable black-box.** Each needs a fault the bench cannot inject yet.

| Rule | Statement | Why not | Pinned by |
|---|---|---|---|
| `fallback.auto` | When a turn fails on a model or network outage, its inputs are retried once on `fallbackRuntime` and the owner is told (`src/notices.mjs:202-283`). | Needs an outage on the primary's model route only: a fault-injecting model gateway. | `test/notices.test.mjs:60,99`, `test/dsh-runtime-fallback.test.mjs` |
| `fallback.return` | When `fallbackReturnAfterMs` passes, the Core drains accepted work and restores the primary (`src/notices.mjs:158-198`). | As above. | `test/notices.test.mjs:290,329` |
| `switch.failed-stays` | When a `/runtime` target cannot start, the previous runtime stays and takes the interrupted inputs back (`src/decisions.mjs:34-38`). | Needs a runtime that fails to start on demand. | `test/decisions.test.mjs:242` |
| `loop.second-stop` | When a session is stopped twice within ten minutes, it moves to a new session that keeps the history (`src/agent-runtime.mjs:358-360`). | Needs two model loops in a row. | `test/daemon.integration.test.mjs:421` |
| `auth.stale-sidecar` | When a tool call comes from a retired daemon generation or runtime, it is refused (`src/agent-runtime.mjs:213-216`). | Needs a sidecar that outlives its Core. | `test/actions.test.mjs:142`, `test/agent-runtime.test.mjs:1265` |
| `iso.user-config` | With `ovIsolation: config-home` the harness reads a daemon-owned config home instead of the user's (`src/opencode.mjs:388-391`). | The suite must not plant anything in the user's harness config. | `test/ov-isolation.test.mjs`, `test/platform-isolation.test.mjs`, `test/dsh-home-config.test.mjs` |

## 6. Mapping from the A2A cases

| A2A | Here | Note |
|---|---|---|
| C0 warm-up | the runner's availability turn (`run.mjs`) | A runtime that cannot answer it is unavailable, not failing. |
| C1 round trip, C2a text in | A1 | |
| C2b card in, C3b card out | out of scope | Connector rendering. |
| C2c file in / C2d image in | A3 / A4 | |
| C3c file out / C3d mention out / C3e reaction out / C3f retract | A5 / A2 / A6 / A7 | |
| C6 named, no mention; C7 continuation | out of scope | The model's reading of the policy; G4 proves the policy arrives. |
| C8 unaddressed | B2 | Here the silence is asserted as a recorded `stay_silent`, not as a timeout. |
| C12 thread | A2 | |
| C4a alternate counting, C4b | C1, C2 | The exchange is cut down to the three mechanisms: marking, no courtesy reply, the fuse. |
| C5 document | out of scope | Platform tool. Its working reaction is B1. |
| C9b during a tool call / C9a while thinking / C9c burst | E1 / E2 / E3 | E1 holds the tool call on a gate instead of timing it. |
| C10 restart | F2, F3 | The line sent while the target is down is the Connector's to buffer: out of scope. |
| C11 flood | E3 (mechanism only) | 100 lines do not fit the time budget; see Open questions. |

## 7. Undeclared differences

These are places where runtimes behave differently and no declared capability says so. They are findings for the refactor. The file references are to feat/vika: on the runtime refactor `src/agy.mjs`, `src/opencode.mjs` and `src/runtime-adapter.mjs` are gone, and their code is under `src/runtime/`.

1. **Worker support is a list of names** (`WORKER_RUNTIMES`, `src/worker-executor.mjs:46`), not a capability. I1 reads `capabilities.worker` where the catalog has it and falls back to that list.
2. **agy steers only from CLI 1.5.20** (`src/agy.mjs:27-32,150-157`). Older versions queue, while the catalog declares `steer`.
3. **The policy text differs by runtime name**: a traex-only "Internal turn completion" section (`src/conversation-policy.mjs:364-371`) and a pi-only shell timeout line (`:439`).
4. **The failure policy differs by name.** An unconfigured claude primary falls back on any failure that is not blocked (`legacyClaude`, `src/notices.mjs:212`). codex has a built-in fallback model (`:225`).
5. **Durable resumes a run the previous daemon left unfinished** (`src/runtime-catalog.mjs:219-221`). The others drop a cut turn (`docs/usage-reference.md:471-472`). F3 records which one happened.
6. **Telemetry differs.** codex records a finished tool as `agent.tool` (`src/codex.mjs:107`); the others record `agent.tool_completed`. Only codex sets `turnId`. opencode never sets token usage (`src/opencode.mjs:135,644,971`), while agy, built on it, does (`src/agy.mjs:273-299`). `agent.thinking` is absent on opencode and agy. `agent.ov_plugin_loaded` exists only on claude (`src/claude.mjs:643`), and `agent.ready` only on durable (`src/durable.mjs:512`). H1 asserts only the common part, and `tel.usage` fails on opencode unless the catalog declares `usage: 'none'`.
7. **Image input is a property of the model**, with no declared capability (`agent/core.md:65`). The host states it with `--no-image-input`.
8. **Ending a turn in place is optional** on the contract (`cancelTurn`, `src/runtime-adapter.mjs:47-50`), and no capability says whether a runtime does it. E5 expects `CANCELLED` unless the runtime declares `turnCancel: 'none'`.
9. **What besides OpenViking stays out is not declared.** claude loads the owner's other MCP servers (`src/claude.mjs:323`), while opencode, agy and dsh run on a daemon-owned config home. `ovIsolation` names the mechanism, not the result.
10. **Model routing special-cases claude by id** (`src/runtime-catalog.mjs:557,592`).
11. **`outputOwnership` is declared by every runtime and read by nothing** outside the catalog. The rule it seems to name (`out.tools-only`) therefore rests on the prompt alone (`agent/core.md:34`). The runtime refactor removes the field.

## 8. Open questions

1. E1 on `queue-next-turn`: the stale refusal quotes the newer input, so the first turn may answer it. The queued line then starts a second turn on an input already decided. Is a second answer there a defect? E1 does not judge the count on that branch.
2. F5 expects no failure notice when `/new` interrupts a turn. That expectation is read from codex (`src/codex.mjs:1106-1111`) and the Core's `onTurnAbandoned` (`src/daemon.mjs:293-297`). It is not verified for every runtime class.
3. F9: the intended outcome when the harness process dies mid-turn is not written down anywhere. The case accepts any single outcome and records it. The owner should pick one.
4. The session id is not in `/status`. Answered: the bench reads it from the `/help` reply (`当前会话：`, `t.sessionId()`). The `sessions` of `/api/activity` are cognition epochs, not native sessions.
5. D2 (`openviking_remember`) and F8 (history catch-up) depend on how faithful the stand-in is. D2 needs it to take a write under `preferences/owner/`; F8 needs a session context that returns the mirrored messages.
6. F9 needs the bench to find the harness process among the Core's children, for each runtime. Answered: it is the Core's one child that is not the probe Connector (`pi` on pi, the `codex` wrapper on codex). The bench kills it with its subtree (`instance.killHarness()`).
7. New instances default to the `workers` scheduler on pi, codex, traex, claude and agy (`docs/usage-reference.md:257`). The main pass runs `legacy`, where steering is observable. Should the main pass run on the default scheduler instead?
8. The A2A flood (C11) has no counterpart. A nightly load case would cover it.
9. dsh, durable and traex were not read class by class for this catalog. Their cases rest on declared capabilities only.
10. `/status` says `状态：模型工作中` only while the model is sampling (`src/agent-runtime.mjs:129-131` `workStatus`, `src/commands.mjs:209-246`). While a turn is inside a tool call, the headline says idle. F4 records the state shown and does not judge it. Should a live turn waiting on a tool read as working?
