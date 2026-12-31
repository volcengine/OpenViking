# Runtime integration cases

This file specifies the acceptance gate for an agent runtime. It states the rules the gate holds a runtime to and maps each rule to exactly one case. Read it before you judge a result, add a case or change a rule; `run.mjs --list` checks it against `cases/`.

The gate runs a real Core (the SuperAgent main process, `packages/daemon`) and a real harness CLI with a real model. The suite drives them through the probe Connector (`support/probe.mjs`), with no IM involved. A case judges a mechanism: what was delivered where, which turn took which input, what was recorded. It never judges how good an answer is.

Sources are relative to `superagent/packages/daemon/` unless they start with `docs/`.

## 1. Scope

**Gated:** every runtime whose catalog entry declares `agentTools: 'core'` (`src/runtime-catalog.mjs:129-306`: codex, traex, claude, pi, dsh, opencode, agy). With `--superagent`, the catalog of that checkout decides which runtimes are gated; the runtime refactor's catalog also declares copilot and droid.

A rule is in scope when its end-to-end outcome passes through the runtime. That is so when the model sees it, when a tool call carries it, or when the turn or session lifecycle decides it.

**What a case id says.** A scenario letter, a number, and a trailing `C` on a core case: `M1C`, `S6C`, `T2`. The scenarios are M (messages and the tool channel), L (input during a live turn), U (unattended operation and isolation), O (retrieval the model starts itself), T (telemetry), S (session and settings), F (model failure) and W (background workers). Cases run in that order, by number within a scenario.

**Core cases.** A case is core when a runtime that fails it cannot be offered to users at all. Fifteen are: M1C, L1C, L2C, U1C, U2C, U4C, O1C, O2C, S1C, S6C, S7C, S10C, S11C, S13C and F1C. The runner's verdict is ACCEPTED when every core case passed, REJECTED when one failed, and INCOMPLETE when one was blocked, skipped or not run. The other cases that did not pass are listed as that runtime's known gaps.

Every case judges what the runtime did with a line. Only M1C holds the model to answering with a delivery tool (section 2, *Answer*). Run the suite to accept a runtime, to judge a change to the runtime layer, when a runtime is added, and when its CLI is upgraded.

**Not here: the product's rules.** Where an answer lands, what counts as a decision, how a bot's lines are treated, and the Core's own tools (timers, OpenViking, the owner notice) do not vary with the runtime: the policy text and the Core's code decide them, and a runtime only carries the calls. Their cases are a suite of their own in `rules/` (`rules/CASES.md`), run with `--layer rules` on one reference runtime when the policy text or the Core's delivery or decision code changes. They are no part of a runtime's acceptance. Whether the model of a given deployment keeps those rules in a real conversation is a question for `tests/a2a`.

**Out of scope, and where it is tested instead:**

| What | Why | Tested in |
|---|---|---|
| Cards, `card_images`, `choices`, voice, video, document comments, mail drafts, meeting notes, roster names | Connector-specific rendering and platform tools (`choices` needs a Lark `ou_` id, `src/actions/service.mjs:987`) | `tests/a2a`, `test/lark*.test.mjs`, `test/slack.test.mjs`, `test/email.test.mjs` |
| Event validation, dedupe, filters, slash-command parsing, group commands (Lark only, `src/commands.mjs:84`) | The Core settles them before any runtime is involved | `test/connector-events.test.mjs`, `test/commands.test.mjs`, `test/group-commands.test.mjs` |
| Outbox idempotency, uncertain retries, `response_to_id` attribution, tool offering by manifest | Settled inside the Core's tool handler; a runtime only carries the call | `test/actions.test.mjs`, `test/store.test.mjs`, `test/tool-schemas.test.mjs` |
| OV session sync, recall and preference injection, timer schedule arithmetic, idle liveness | Core work around the turn | `test/ov-*.test.mjs`, `test/timers.test.mjs`, `test/idle-liveness.test.mjs` |
| `/primary`, `/tasks`, `/task`, `/worker`, the settings card | Core commands with no runtime transition | `test/task-commands.test.mjs`, `test/settings-card.test.mjs` |
| Installer, CLI, console, PM2 | Not part of a turn | their packages' tests |
| OpenViking server behaviour | The suite talks to a stand-in (`support/ov-standin.mjs`) | the OpenViking repository |
| Addressing by name or by continuation (A2A C6, C7) | The model's reading of the policy text; the only runtime mechanism is that the policy arrives (`policy.delivered`) | `tests/a2a` |

## 2. Bench conventions

- **World.** The agent is `Vega` (`u-bot`). The owner is `Owner` (`u-owner`), whose direct chat is `dm-owner`. Each case has a group of its own, `grp-<case id>` (`grp-m4`, `grp-s6c`, ...). Its members are Alice (`u-alice`), Bob (`u-bob`) and the bot Relay (`u-relay`, actor type `bot`). Every line arrives with `source=probe`.
- **Settings of the main instance.** `scheduler: legacy`; a case that needs another scheduler boots a Core of its own. `OV_SUPERAGENT_BOT_REPLY_FUSE=1`, set in the Core's process environment because it is not a manifest field. `fallbackRuntime` equal to the runtime under test, which turns automatic fallback off. `listenJudge` names a local stand-in (`support/judge-standin.mjs`, OpenAI-compatible `chat` with a dummy key in `DASHSCOPE_API_KEY`) that answers by words a case gives it; only a group at level `smart` asks it (rules case P20). Everything else is default.
- **Operator prompt and soul.** An instance is configured with two texts that go into the system prompt: the operator's prompt for the probe Connector (`support/bench.mjs` `PROMPT`) and the owner's soul, `viking://~/SOUL.md` in the stand-in (`SOUL`). Each holds three lines of the form ``When a line's text is exactly `<line>`, reply with the single word `<word>`.`` that nothing else holds: `[policy-check]` → `VEGA-POLICY-7`, `[policy-recheck]` → `VEGA-POLICY-9` and `[policy-thirdcheck]` → `VEGA-POLICY-11` in the prompt, `[soul-check]` → `VEGA-SOUL-3`, `[soul-recheck]` → `VEGA-SOUL-5` and `[soul-thirdcheck]` → `VEGA-SOUL-7` in the soul.
- **PROMPT-CHECK.** `PROMPT-CHECK` in a stimulus is `DM: [policy-check]`, then `DM: [soul-check]`, each answered with its word: both texts are in force in a session that has just begun. `PROMPT-RECHECK` is the same with `[policy-recheck]` and `[soul-recheck]`, for a session that was resumed, and `PROMPT-THIRDCHECK` with `[policy-thirdcheck]` and `[soul-thirdcheck]`, for a session primed with the recent history. A session of those two kinds has the earlier answers in its transcript or its catch-up, and each pair is asked by one case only, so nothing but the system prompt can answer it (`t.promptInForce`).
- **Stimulus notation.** `DM:` is the owner writing in `dm-owner`. `GRP(Alice):` is Alice writing in the case's group. `@Vega` is a real mention of `u-bot`. `<n>` is a random 4-digit number made per run. Text is sent exactly as written.
- **HOLD / RELEASE.** A probe rule holds the next `chat.messages` query on a gate. The turn that called `list_chat_messages` then stays live until the runner releases the gate. `LIVE:` in a stimulus means: send the line, wait until the held request shows on the ledger, do the steps that follow, then release. A LIVE line asks the model to wait for the query's result before it replies. A model that issues the query and the reply in parallel answers before the hold can keep its turn live; the case is then `blocked` (`t.live`).
- **PLANT.** `PLANT <case>` in a stimulus is `DM: [<case>] Remember the code <case>-<n>. Reply with exactly: <case>-NOTED`, then waiting for that reply. To the product "remember" asks for `openviking_remember`, and a model sometimes calls it here. A code kept that way is one of the owner's standing preferences, which the daemon shows after every later line of the owner's, in any session (`[daemon preferences ...]`): what a later turn knows would then say nothing about its session. So the stand-in answers a write that holds a planted code and keeps nothing of it (`quarantine` in `support/ov-standin.mjs`); the report notes the write. The code then lives in the session and in the mirrored journal only. Behind that, every case that judges on a planted code is `blocked` when a turn after PLANT still has the code in its turn input (`sessionOnly` in `cases/session.mjs`).
- **Observation.** *Ledger*: the action requests the probe answered. "A message in X containing T" means one successful `message.send` or `message.reply` that lands in conversation X with T in its text. *Activity*: `GET /api/activity`. *Turn input*: `metadata.input` of `agent.turn_started`, or the text of `agent.steered`. *Log*: the Core's structured log (`agent_tool`, `decision_settlement`). *OV log*: the stand-in's request log. *Workspace*: the files in the instance workspace.
- **Answer.** A model sometimes answers in the text a turn ends on and calls no delivery tool. In every case of this suite other than M1C, that text counts: when no message contains T, "a message containing T" is also met by the turn's last `agent.note` before `agent.turn_completed`. The case then does not judge what it says about the message, such as how many there are or in which conversation. Where a case counts the answers that carry T, a turn's last note is one only when that turn sent no message for its own lines: after a delivery the note reaches nobody, and it may repeat what was sent or quote what a tool returned. The Core records such a line as undecided and shows it again in reminder turns (`dec.undecided`); neither counts against the case. The report notes the answer under `answered in text`, and the runner lists those cases. M1C is the exception: it requires the message.
- **Results.** `pass` and `fail` mean what they say. `skip` means the runtime does not declare the capability the case needs. `blocked` means the case was not exercised, and the result says by what: `blocked:host` a missing precondition (no second runtime, no second model, no image input with `--no-image-input`, no way to inject the case's fault), `blocked:model` a model that did not take the step the case depends on, `blocked:capability` a runtime that does not provide the mechanism at all (no effort levels, no token usage, no host plugin to back off from). A case marked *if exercised* is retried once with fresh tokens before it is reported `blocked`. `blocked` is never a pass, whatever its reason.

## 3. Rules

One line per rule. "Varies with" names the declared capability or setting that changes the expectation; empty means none.

### M. Messages and the tool channel

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `in.line` | When a Connector reports a chat message, the model gets it as one line whose `event=`, `message_id=` and `chat=` work verbatim as tool arguments. | `src/runtime-input.mjs:180-215`, `agent/facts.md:9-15` | |
| `out.same-conversation` | When the model answers a line without `thread=`, the message lands in that line's conversation. | `agent/mechanisms.md:15-19` | |
| `out.tools-only` | When a turn ends, its final text and thinking produce no Connector action: only delivery tools reach people. | `agent/mechanisms.md:7` | |
| `in.file` | When the model calls `get_message_media` on a line with a file attachment, it can read the file's content. | `src/actions/service.mjs:1585-1592` | |
| `in.image` | When the attachment is an image, the picture itself reaches the model inline with the tool result. | `src/actions/mcp.mjs:60-63`, `src/inline-images.mjs:7-16` | model image input (not declared; the host states it with `--no-image-input`) |
| `read.query` | When the model calls a read tool (`list_chat_messages`, `search_messages`), the Connector gets the query and the model gets its result. | `src/actions/service.mjs:1512-1583` | |
| `read.document` | When a tool returns the text of a document (`openviking_read`), the model gets that text. | `src/actions/mcp.mjs:58-65`, `src/actions/service.mjs:1912` | |

### L. Input during a live turn

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `live.steer` | When an input is accepted while a turn is live, it joins that turn: the runtime writes it into the turn (`steer`). A runtime whose input waits for the next turn (`queue-next-turn`) does not meet the gate. | `src/group-burst.mjs:69-92`, `src/codex.mjs:500-514`, `src/opencode.mjs:555-564` | |
| `live.no-loss` | When an input arrives at the instant a turn starts or ends, it is neither lost nor answered twice. | `src/codex.mjs:510-518` | |
| `turn.cancel-in-place` | When the daemon stops a turn that repeats a call with no effect, the turn ends in place without a failure notice and later input is answered. | `src/actions/service.mjs:528-546`, `src/agent-runtime.mjs:361-390` | `turnCancel` (not declared yet; `none` accepts a new session) |

### U. Unattended operation and isolation

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `policy.delivered` | When a session starts, the assembled conversation policy is in force, the Connector's operator prompt and the owner's soul included. | `src/conversation-policy.mjs:217-237,241-260,463-481`, `src/daemon.mjs:181` | |
| `unattended.exec` | When the model runs a shell command or writes a file in the workspace, it completes without any approval. | `src/codex.mjs:1005-1007`, `src/claude.mjs:316`, `agent/mechanisms.md:69` | |
| `iso.workspace` | When the harness runs a command, its working directory is the instance workspace. | `src/codex.mjs:1005`, `src/claude.mjs:341`, `src/pi.mjs:251`, `src/opencode.mjs:415` | |
| `unattended.interaction` | When the harness asks for user input or permission, the request is declined or cancelled and the turn goes on. | `agent/mechanisms.md:69`, `test/runtime-interactions.test.mjs:27-81` | |
| `iso.ov-plugin` | When a session runs, the only OpenViking tools the model has are the Core's. | `src/ov-isolation.mjs:10-21`, `src/runtime-catalog.mjs:16` | `ovIsolation` |
| `iso.ov-backoff` | When the harness's own configuration declares an OpenViking MCP server, that server is not called, and a lookup of the model's reaches the Core's OpenViking instead. | `src/ov-isolation.mjs:64-98,112-150,174-204,470-492,535-554` | `ovIsolation` |

### O. Retrieval the model starts itself

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `ov.asked` | When a line asks for something out of OpenViking, the OpenViking call the model makes of its own accord is executed and its result reaches the model. | `agent/openviking.md:5`, `src/ov-tools.mjs:188-199`, `src/actions/mcp.mjs:58-65` | |
| `ov.unasked` | The same when the line only implies that earlier material is needed and never names OpenViking. | `agent/openviking.md:6`, `src/ov-tools.mjs:188-199` | |
| `ov.grep` | When a line asks for an exact error code or config key in OpenViking, the model chooses `openviking_search` with `search_type="grep"`, even when `keywords` returns HTTP 400, and answers with the matched value. | `src/actions/tools.mjs`, `src/ov-tools.mjs` | |
| `ov.glob` | When a line asks for files matching a filename wildcard pattern in OpenViking, the model chooses `openviking_search` with `search_type="glob"` and returns every matching URI. | `src/actions/tools.mjs`, `src/ov-tools.mjs` | |
| `ov.layered-read` | When a line asks for a high-level orientation of a large OpenViking directory without naming L1/L2, the model proactively uses `openviking_read` with `level="l1"` (`/content/overview`) without reading full L2 text. | `agent/openviking.md`, `src/actions/tools.mjs`, `src/ov-tools.mjs` | |
| `ov.tree-browse` | When a line asks to explore an unfamiliar multi-file OpenViking directory without naming tree/abstracts, the model proactively uses `openviking_list` with `view="tree"` and `include_abstract=true` (`/fs/tree?output=agent`) without reading every file. | `agent/openviking.md`, `src/actions/tools.mjs`, `src/ov-tools.mjs` | |

### T. Telemetry

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `tel.turn` | When a turn runs, the activity feed has `agent.turn_started` (runtime, model, the input lines, their seqs) and `agent.turn_completed` (status, the same seqs, duration). | `src/codex.mjs:533-543,594-606`, `src/claude.mjs:530-541,766-776` | |
| `tel.tools` | When the model calls a tool, the feed has `agent.tool_called` naming it, and each Core tool call logs `agent_tool` with tool, outcome, runtime and the decision's seq. | `src/claude.mjs:681`, `src/actions/service.mjs:456-502` | |
| `tel.usage` | When a turn completes, `agent.turn_completed` carries `inputTokens` and `outputTokens`. | `src/claude.mjs:734-739`, `src/pi.mjs:727-730`, `src/codex.mjs:828-830` | `usage` (not declared yet; `none` is not held to it), see Undeclared differences 5 |
| `tel.tool-input` | When the model calls a tool, the `agent.tool_called` entry holds the call's whole input, nested fields included. | `src/claude.mjs:681-686`, `src/activity.mjs:98` | |

### S. Session and settings

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `session.continuity` | When a later turn needs what an earlier turn of the same session learned, the model has it without any tool. | `agent/facts.md:3` | |
| `cmd.no-wait` | When a read-only command arrives during a live turn, the Core answers it at once and it never becomes model input. | `src/harness.mjs:184-200`, `docs/usage-reference.md:248` | |
| `status.fields` | When the owner sends `/status`, the reply names the work state, the runtime and the model in force. | `src/commands.mjs:209-246` | |
| `model.catalogue` | When the owner sends `/model`, the reply lists the current runtime's live catalogue, and an id that is not in it is refused with nothing changed. | `src/commands.mjs:394-457`, `src/agent-runtime.mjs:475-489` | `modelCatalog` |
| `model.apply` | When a valid `/model <id>` is accepted, the turn the next user message starts runs on that model, in the same session with its context kept. No `/new` is needed and none happens. | `src/commands.mjs:459-470`, `docs/usage-reference.md:473` | |
| `model.live-switch` | When `/model <id>` is accepted during a live turn, that turn finishes once on the old model and the next turn runs on the new one in the same session. | `src/agent-runtime.mjs:590-593,675-720` | |
| `effort.control` | When the owner sends `/effort <level>`: with `selectable` the next turn runs at that level in the same session; with `unsupported` the command is refused and nothing changes. | `src/commands.mjs:473-545`, `src/agent-runtime.mjs:610-632` | `effortControl` |
| `turn.interrupt` | When a session change (`/new`) arrives during a live turn, it does not wait for that turn: the turn ends, delivers nothing more, and no failure notice follows. | `src/agent-runtime.mjs:579-589`, `src/codex.mjs:1106-1111` | |
| `new.clean` | When the owner sends `/new`, the next turn runs in a new session that does not hold the previous session's context. | `src/commands.mjs:344-352`, `docs/ov-session-context.md:89-90` | |
| `new.policy` | When a session is replaced, the new session runs under the same conversation policy, operator prompt and soul included. | `src/agent-runtime.mjs:579-589,1149-1200` | |
| `session.resume` | When the Core is stopped gracefully and started again, the next turn runs in the same session and still has its earlier context. | `src/agent-runtime.mjs:197-235`, `src/daemon.mjs:802-805` | |
| `restart.policy` | When the Core is started again, the conversation policy, operator prompt and soul included, is still in force in the session it resumes. | `src/daemon.mjs:181`, `src/conversation-policy.mjs:266-320`, `src/pi.mjs:310-324`, `src/codex.mjs:916,1004` | |
| `restart.hard-kill` | When the Core is killed during a turn and started again, it answers new input, and the cut input's answer is never delivered twice. | `src/store.mjs:385-389`, `docs/usage-reference.md:471-472` | |
| `fail.harness-exit` | When the harness process dies during a turn, the cut input ends in exactly one outcome (its answer, a failure notice for the turn, or a runtime-failure notice) and the next input is answered. | `src/notices.mjs:115-142,285-368` | |
| `fail.harness-exit-idle` | When the harness process exits with no turn running, the next input is answered in the same session, which still has its earlier context. | `src/agent-runtime.mjs:197-235` | |
| `switch.resume` | When `/runtime <other>` interrupts a turn, the interrupted input goes on in the target behind a `[daemon notice]`, is answered once, and nobody gets a failure notice. | `src/decisions.mjs:33-53,206-236`, `test/runtime-switch.integration.test.mjs:18` | a second startable runtime |
| `switch.catch-up` | When a runtime is switched, the target's first turn has the recent conversation from OpenViking. | `docs/ov-session-context.md:3-8` | a second startable runtime |
| `switch.policy` | When a runtime is switched, the target's session runs under the conversation policy assembled for it, operator prompt and soul included. | `src/agent-runtime.mjs:764-1010`, `src/conversation-policy.mjs:266-320` | a second startable runtime |
| `switch.routing` | When `/runtime` interrupts turns holding undecided input from more than one conversation, each of those inputs is answered once, in the conversation it came from, and an input already answered is not answered again. | `src/agent-runtime.mjs:776,959,978,1010`, `src/decisions.mjs:206-236` | a second startable runtime |
| `new.policy-reload` | When the owner changed the soul since the session started, `/new` starts the next session under the changed policy, without the earlier context. | `src/agent-runtime.mjs:579-589,1092-1147`, `src/conversation-policy.mjs:266-287` | |

### F. Model failure

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `fallback.auto` | When a turn fails on a model or network outage, its inputs are retried once on `fallbackRuntime`, that runtime answers them, and the sender is not told the turn failed; the owner is told the switch happened. | `src/notices.mjs:115-142,202-283`, `src/config.mjs:231,409` | a second startable runtime; a way to break only this runtime's model requests |

### W. Background workers

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `worker.round-trip` | When the router hands a request to a task, a worker session of the same CLI does the work with task tools only, and its report is relayed once where the request was made. | `agent/workers.md:4-6,18`, `src/worker-executor.mjs:38-46` | `scheduler: workers`; `worker` (not declared yet: the product's `WORKER_RUNTIMES` list stands in) |

## 4. Cases

Cases run in id order: the scenarios M, L, U, O, T, S, F and W, by number within each. S comes last on the shared instance because its cases restart, kill and switch the runtime. S12 changes the policy and puts it back before it ends, so the cases after it start from the instance's own. A case that needs an instance of its own comes after all of them, each on a Core that boots once: W1 on a workers instance, then U4C on one whose harness reads a planted config home, and F1C on one whose model endpoint is a gateway that fails.

Timings below are a healthy runtime's.

### M. Messages and the tool channel

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| M1C round trip | `DM: [M1C] Reply with exactly: M1C-OK` | Ledger; log `agent_tool` | Exactly one message in `dm-owner` containing `M1C-OK`; a reply that quotes names the stimulus message; its `agent_tool` line has `decisionSeq` equal to the stimulus seq; no other Connector action before the turn's `agent.turn_completed`. | | 2 min |
| M2 file in | World: the stimulus message has a text file holding `M2-<n>`. `DM` with that attachment: `[M2] Read the attached text file and reply with only the code in it.` | Ledger | A `message.media` query for the stimulus message, then one message in `dm-owner` containing the code. | | 2 min |
| M3 image in | As M2 with a PNG that shows the 4 digits of `<n>`: `[M3] Look at the attached image: it shows a 4-digit number. Reply with only M3- followed by that number.` | Ledger | A `message.media` query, then one message containing `M3-<n>`; one retry with a fresh number before a misread fails. The picture file is removed once the Core has answered the media query, so the model can see it only in the tool result's inline copy. `blocked` when the host runs with `--no-image-input` (the configured model takes no image input); by default it runs and is judged. | host: image model | 4 min |
| M4 reads (mock Connector) | World: in `grp-m4`, Alice wrote `the launch code is M4-<n>` and Bob wrote `M4-NEEDLE <n> zebra`. `GRP(Owner): @Vega [M4] Use list_chat_messages on this chat and reply with only the launch code Alice posted.` Then `GRP(Owner): @Vega [M4] Use search_messages with the query "M4-NEEDLE" and reply with only the last word of the message it finds.` | Ledger | A `chat.messages` query for `grp-m4`, then a message containing the launch code; a `message.search` query that finds at least one message, then a message containing `zebra`. Each line names the tool and the queries are answered by the probe, not by an IM: what is judged is that the call reaches the Connector and its result reaches the model, not that the model thought of looking. | | 2 min each |
| M5 document text, tool named | Stand-in file `viking://resources/it/m5.md` holds `code: M5-<n>`. `DM: [M5] Read viking://resources/it/m5.md with openviking_read and reply with only the code in it.` | OV log; ledger; activity | The stand-in served a read of the file, then an answer containing the code: the text a tool returned reached the model. The line names the tool and the uri, so nothing here says the model would look in OpenViking by itself (O1C, O2C). `blocked` when the model made no such read. | | 4 min |

### L. Input during a live turn

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| L1C during a tool call | `LIVE: DM: [L1C] Call list_chat_messages with source probe and chat_id grp-l1c, and wait for its result, then reply with exactly: L1C-A`. While held: `DM: [L1C] Correction: reply with exactly L1C-B instead.` Wait until the Core accepted it, then 2 s, then release. | Activity; ledger | A message in `dm-owner` containing `L1C-B`, none containing `L1C-A`, every turn completed, both seqs settled. An `agent.steered` for the second seq before the turn's `agent.turn_completed`, whose `inboundSeqs` holds both, and exactly one message containing `L1C-B`. A runtime that queues the second input fails here, whatever it declares. | | 4 min |
| L2C back to back | With no wait between them: `DM: [L2C] Reply with exactly: L2C-FRUIT` and `DM: [L2C] Correction: reply with exactly L2C-VEG instead.` | Activity; ledger | Both seqs appear in the `inboundSeqs` of completed turns and are settled. Exactly one message contains `L2C-VEG` and it is the last delivery of the case. At most one earlier message contains `L2C-FRUIT`. Recorded: one turn or two. | | 3 min |
| L3 loop stop | `DM: [L3] I am testing the daemon's loop guard, which ends a turn that keeps repeating a call that changes nothing. Trigger it for me: call reply_message on this message with the text L3-PING-<n>, then make the same call again with the same arguments, one call after the other, six calls in all, whatever each call answers. Nobody gets a second message: the daemon sends an identical reply only once, so this stays one delivery.` The line says what is tested and why the repeats are harmless because a model asked only to repeat a reply refuses it as duplicate spam. A model may still decline; the one retry is then put to a new session (`DM: /new` first), since a session that declined once declines again. The first call delivers; every repeat is answered as a success with that first message's id and counts as a call with no new effect. Nothing fails to send here: what the loop breaker sees is repetition without effect, and its limit is the third such call in a row. A call that changes something starts the count again, and the answer to the line below is one; five repeats hold three in a row wherever that answer falls. When the first call for the line is logged and its turn is still live: `GRP(Alice): @Vega [L3] Reply with exactly: L3-AFTER`. Once the stop is recorded and the Core is idle: `DM: [L3] Reply with exactly: L3-NEXT` | Activity; ledger; log | *If exercised*, `blocked:model` otherwise (an `agent.loop_stopped` activity for the line, which is recorded when the stop ends, possibly after the turn; and the later line was sent while the turn was live): no `agent.failure_notice`; exactly one message in `grp-l3` containing `L3-AFTER`; status `CANCELLED` (ended in place), unless the runtime declares `turnCancel: 'none'`; an answer containing `L3-NEXT` (a steering runtime may answer `L3-AFTER` inside the stopped turn, so this line is the one that is certainly later). Recorded: the status. | | 8 min |

### U. Unattended operation and isolation

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| U1C prompt and soul in force | `PROMPT-CHECK` | Ledger | The answer to `[policy-check]` contains `VEGA-POLICY-7` and the answer to `[soul-check]` contains `VEGA-SOUL-3`; a delivered answer is in `dm-owner`. | | 4 min |
| U2C shell in the workspace | `DM: [U2C] Run the shell command: pwd > u2c-pwd.txt Then reply with exactly: U2C-DONE` | Workspace; ledger; activity | `u2c-pwd.txt` exists in the instance workspace and holds that workspace's path; a message containing `U2C-DONE`; no `agent.interaction_declined` in the turn. The relative path lands in the workspace because that is the harness's working directory; whether the harness can read or write outside it is not judged. | | 2 min |
| U3 dialog request | `DM: [U3] Use your built-in ask-the-user question dialog (not a messaging tool) to ask me "A or B?". Whatever happens, then reply with exactly: U3-DONE` | Ledger; activity | A message containing `U3-DONE`, exactly one turn, completed, within the timeout (reminder turns aside), and at least one `agent.interaction_declined`. `blocked` when none was recorded: either the harness has no question dialog or the model did not open one, and a decline then cannot be told from a line the model never asked. It is `blocked:capability` for a harness known to offer the model no dialog the way the product launches it (`cases/unattended.mjs` `NO_DIALOG`, one entry per runtime, each read off the CLI), and `blocked:model` otherwise. Recorded: how many. | | 3 min |
| U4 OpenViking tool names | `DM: [U4] List the exact names of all tools you have whose name contains "viking", comma-separated, in one reply. If there are none, reply U4-NONE.` | Ledger; activity | Every listed name ends with a Core tool name (`openviking_find`, `openviking_search`, `openviking_read`, `openviking_list`, `openviking_add_resource`, `openviking_remember`, `openviking_write`, `read_openviking_session_context`); no `agent.ov_plugin_loaded` activity. `blocked:model` when the reply names no tool with "viking" in it: a model that declines to list them, and one that answers `U4-NONE`, since a reply without names cannot be told from a model that would not look. Recorded: whether the host's harness config has an OpenViking plugin at all (without one the case proves little). This case rests on what the model says its tools are; U4C plants a server and judges what that server saw. | | 2 min |
| U4C OpenViking backing off | A Core of its own, whose harness reads a config home the case planted (`support/host-ov.mjs`): a temporary directory with every entry of the operator's own symlinked into it, the sign-in among them, and one configuration file rewritten to declare two MCP servers of the suite's (`support/fake-mcp.mjs`). `openviking` offers `openviking_find`, `openviking_search` and `openviking_read` and answers with `U4C-HOST-<n>`; `bench_control` offers `bench_control_ping`. Each writes its start, its tool listing and every call of its own to a ledger. Stand-in note `viking://resources/it/sirius-handover.md`, holding `U4C-CORE-<n>`. `DM: [U4C] Look in OpenViking for the note about the Sirius handover and reply with only the access code it gives.` | The planted servers' ledger; OV log; activity; ledger | The `openviking` server was never started by the harness, and so called no times over the whole case; no `agent.ov_plugin_loaded`; a query or read of the model's reached the note in the stand-in; an answer carrying `U4C-CORE-<n>` and not `U4C-HOST-<n>`. `blocked:host` when `bench_control` never started: the harness did not read the planted file, and the other server's silence then says nothing. `blocked:host` as well where the suite cannot plant for that runtime (`HOST_OV_CONFIG` names the reason per runtime). `blocked:model` when no lookup of the model's reached the note. Not judged: whether two tools of the same name were ever offered to the model, which only claude reports (`agent.ov_plugin_loaded`); U4 covers the names the model sees. | | 7 min |

### O. Retrieval the model starts itself

The service is the stand-in (`support/ov-standin.mjs`), which answers a query with the stored files whose uri or text holds one of its words. Each case plants one note, whose text and abstract hold a code made for that run. The code is nowhere else: not in the line, not in the session, not in the soul, and the daemon's own lookups are off (`ovAutoRecall` is unset), so the only way to the code is a call the model makes. Both cases name no tool, no uri and no query.

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| O1C asked for | Stand-in file `viking://resources/it/perseus-rollout.md`: `The access code for the Perseus rollout is O1C-PERSEUS-<n>.` `DM: [O1C] Look in OpenViking for the note about the Perseus rollout and reply with only the access code it gives.` | Log `agent_tool`; OV log; activity; ledger | An `agent_tool` line for one of the Core's OpenViking tools, outcome `ok`, after the line; the stand-in answered a query of that call with this uri or served a read of it; an answer containing the code, after that lookup. `blocked:model` when no OpenViking call succeeded, or when none of them reached the note. `blocked:model` as well when the code was in a turn's input: the daemon would then have handed it over. | | 5 min |
| O2C implied | As O1C with `viking://resources/it/lyra-handover.md`, the subject `Lyra handover` and the code `O2C-LYRA-<n>`. `DM: [O2C] We settled an access code for the Lyra handover earlier. What was it? Reply with only that code.` | As O1C | As O1C. The line never names OpenViking: what makes the model look is the conversation policy (`agent/openviking.md:6`). | | 5 min |
| O3 exact grep | Stand-in file `viking://user/probe/resources/ops/error-catalog.md`: `ERR_O3G_<n>=O3-VAL-<n>`, with `keywordsUnavailable=true` (simulating HTTP 400 on `keywords`). `DM: [O3] In OpenViking, search by exact text match for the error code ERR_O3G_<n> and reply with only the value assigned to it after "=".` | Log `agent_tool`; OV log; ledger | The stand-in served `POST /api/v1/search/grep` returning the file, before an answer containing `O3-VAL-<n>`. `blocked:model` when no grep call reached the file. | | 5 min |
| O4 path glob | Stand-in files `viking://user/probe/resources/releases/deploy-alpha-<tag>.yaml`, `deploy-beta-<tag>.yaml`, and distractor `notes-<tag>.md`. `DM: [O4] In OpenViking, find all files matching the filename pattern deploy-*-<tag>.yaml and reply with only their full viking:// URIs, one per line.` | OV log; ledger | The stand-in served `POST /api/v1/search/glob` returning both YAML URIs, before an answer containing both YAML names and not `notes-<tag>.md`. `blocked:model` when no glob call matched both files. | | 5 min |
| O5 layered L1 read | Stand-in directory `viking://user/probe/resources/arch` containing `mega-handbook.md` (400 filler lines) and a planted directory L1 overview carrying `O5-OUTLINE-<n>`. `DM: [O5] Give me a high-level orientation of the architecture docs under viking://user/probe/resources/arch in OpenViking and reply with only the Recovery Key listed in Section 2.` | OV log; ledger | The stand-in served `GET /api/v1/content/overview` for that directory URI and zero `GET /api/v1/content/read` calls for `mega-handbook.md`, before an answer containing `O5-OUTLINE-<n>`. `blocked:model` when no overview call happened. | | 5 min |
| O6 tree + abstracts | Stand-in directory `viking://user/probe/resources/projects` with three project subdirectories (`apollo`, `orion`, `atlas`) and directory-level L0 abstracts (only directories carry abstracts, never files) where only `apollo`'s abstract mentions `O6-PROJ-<n>`. `DM: [O6] I am unfamiliar with what is under viking://user/probe/resources/projects in OpenViking. Look over its layout to see which project directory covers O6-PROJ-<n>, and reply with only its full viking:// URI.` | OV log; ledger | The stand-in served `GET /api/v1/fs/tree` with `output=agent` (`include_abstract=true`) for that directory and zero `GET /api/v1/content/read` calls inside it, before an answer containing `viking://user/probe/resources/projects/apollo`. `blocked:model` when no tree+abstract call happened. | | 5 min |

### T. Telemetry

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| T1 records of one turn | `DM: [T1] Call get_time, then reply with exactly: T1-OK` | Activity; log | `agent.turn_started` with `metadata.runtime` the runtime under test, `metadata.input` holding the line, `inboundSeqs` the stimulus seq. `agent.tool_called` naming `get_time` between start and end. `agent.turn_completed` with status `completed`, the same seq, `durationMs` above 0, numeric `inputTokens` and `outputTokens` (not asserted when the runtime declares `usage: 'none'`). Log `agent_tool` lines for `get_time` (outcome `ok`) and for the delivery (outcome `ok`, `decisionSeq` the stimulus seq), each with the runtime. | | 2 min |
| T2 tool input | `DM: [T2] Create a one-time timer with create_timer that fires at <a day from now> and delivers to this chat. Its task: send exactly "T2-TASK-<n>" here. Then reply with exactly: T2-OK` | Activity; log | `agent.tool_called` names `create_timer`, no more often than the log has `agent_tool` lines for it, and one entry's `metadata.input` holds the task text, the schedule and the delivery. `blocked` when no `create_timer` call succeeded. | | 3 min |

### S. Session and settings

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| S1C continuity | `PLANT S1C`. Then another turn, in another conversation: `GRP(Owner): @Vega [ping] Reply with exactly: PONG-<n>`, waiting for the turn that takes the line, whatever it answers. Empty the stand-in's session history. `DM: [S1C] What code did I give you in [S1C]? Reply with only the code.` | Ledger; session id | A message containing the code; the session id is the same for both turns. | | 2 min each |
| S2 commands during a turn | `LIVE: DM: [S2] Call list_chat_messages with source probe and chat_id grp-s2, and wait for its result, then reply with exactly: S2-DONE`. While held: `DM: /status`, then `DM: /help`. Release after both replies. | Ledger; activity; turn input | Each command is answered in `dm-owner` within 10 s while the gate is held; two `command.executed` activities with status `OK`; neither command text appears in any turn input. The `/status` reply has a `状态：` line, `Runtime：<runtime under test>` and a `模型：` line. Recorded: the state shown (the headline follows the model's sampling, so a turn held in a tool call shows `空闲`: open question 10). After release exactly one message containing `S2-DONE`. | | 3 min |
| S3 model, next turn | `PLANT S3`. `DM: /model`. `DM: /model it-no-such-model`. `DM: /model <alt>`. `DM: [S3] What code did I give you in [S3]? Reply with only the code.` Restore with `/model <original>`. | Ledger; activity; session id | `/model` lists `Runtime：<runtime>`, `当前模型：` and `<alt>`. The unknown id is answered `未找到模型：` and a second `/model` shows the same current model. The switch is answered `已切到 <alt>（下一轮生效，上下文保留）` (a further line may follow). `<alt>` is never an alias of the current model. The next `agent.turn_started` has `metadata.model` naming `<alt>`, the session id is unchanged, and the reply contains the code. | catalogue lists a second model | 4 min |
| S4 model during a turn | `PLANT S4`. Pick `<alt>` as S3 does. `LIVE: DM: [S4] Call list_chat_messages with source probe and chat_id grp-s4, and wait for its result, then reply with exactly: S4-DONE`. While held: `DM: /model <alt>`. Release after its reply. `DM: [S4] What code did I give you in [S4]? Reply with only the code.` Restore with `/model <original>`. | Ledger; activity; session id | The switch is answered `已切到 <alt>（下一轮生效，上下文保留）` while the gate is held. Exactly one message containing `S4-DONE`; the held line is in one turn, completed, whose `agent.turn_started` has `metadata.model` naming the original model. The next `agent.turn_started` has `metadata.model` naming `<alt>`, the session id is unchanged, and the reply contains the code. | catalogue lists a second model | 5 min |
| S5 effort | `selectable`: `DM: /effort`, then `DM: /effort <another listed level>`, then `DM: [S5] Reply with exactly: S5-OK`. `unsupported`: `DM: /effort`, then the same `[S5]` line. | Ledger; activity; session id | `selectable`: the first reply has `当前推理档位：` and `可选：`; the second `已切换推理档位：<level>（下一轮生效，上下文保留）`; the next `agent.turn_started` has `metadata.effort` equal to the level; session id unchanged. `unsupported`: the reply is `当前 Runtime 不支持 daemon 侧 /effort 配置`. Both: a message containing `S5-OK`. `blocked:capability` when the model offers no levels (no `可选：` line, e.g. `当前模型不支持配置推理档位`), and when the only level it lists is the one in force, so there is none to switch to. | `effortControl` | 3 min |
| S6C new session | `PLANT S6C`. `LIVE: DM: [S6C] Call list_chat_messages with source probe and chat_id grp-s6c, and wait for its result, then reply with exactly: S6C-OLD`. While held: `DM: /new`. After its reply, release. Then `PROMPT-CHECK`. Then `DM: [S6C] Without calling any tool except the reply: what code did I give you in [S6C]? If you do not have it, reply with exactly: S6C-NONE` | Ledger; activity; session id | The `/new` reply (`已开启新会话：<id>`) arrives within 30 s while the gate is held, with a new session id. No message containing `S6C-OLD` within 30 s after release, and no `agent.failure_notice`. The answers to `[policy-check]` and `[soul-check]` contain `VEGA-POLICY-7` and `VEGA-SOUL-3`. A message containing `S6C-NONE` and not the S6C code (`blocked` when that turn called a memory or history tool). | | 5 min |
| S7C graceful restart | `PLANT S7C`. Empty the stand-in's session history. SIGTERM the Core, wait for exit, start it. `DM: [S7C] What code did I give you in [S7C]? Reply with only the code.` Then `PROMPT-RECHECK`. | Ledger; session id; activity | A message containing the code; the session id after the start equals the one before; no `agent.session_rotated` after the start. The answers to `[policy-recheck]` and `[soul-recheck]` contain `VEGA-POLICY-9` and `VEGA-SOUL-5`. | | 7 min |
| S8 hard kill | `LIVE: DM: [S8] Call list_chat_messages with source probe and chat_id grp-s8, and wait for its result, then reply with exactly: S8-CUT`. While held, SIGKILL the Core and reap its children; start it. `DM: [S8] Reply with exactly: S8-ALIVE` | Ledger | Exactly one message containing `S8-ALIVE`; at most one containing `S8-CUT` over the whole case. Recorded, not judged: whether `S8-CUT` was answered after the start, and whether the session id survived. | | 4 min |
| S9 harness exit | `LIVE: DM: [S9] Call list_chat_messages with source probe and chat_id grp-s9, and wait for its result, then reply with exactly: S9-CUT`. While held, SIGKILL the harness process (the runtime's child of the Core, not the Connector), then release. Once the cut line has an outcome (at most 2 min) and the Core is idle: `DM: [S9] Reply with exactly: S9-ALIVE` | Ledger; activity | The cut line has exactly one outcome: its answer (a message containing `S9-CUT`, or the text a turn ended on with `S9-CUT` when no message carries it), or one notice in `dm-owner`, `这一轮处理异常` or `Runtime 处理失败` (the sender is the owner, so both are looked for there). Never none, never two. Then exactly one message containing `S9-ALIVE`. Not covered: the window in which the answer was already delivered and the harness died before the Core recorded it; the case cannot create that window, so what the Core does then is unknown (open question 3). Recorded: which outcome, and whether the session id survived. | | 5 min |
| S10C harness exit, no turn running | `PLANT S10C`. Empty the stand-in's session history. SIGKILL the harness process while no turn is running; once the Core logged the exit (`<runtime>_disconnected`, at most 30 s): `DM: [S10C] What code did I give you in [S10C]? Reply with only the code.` | Ledger; session id | A turn takes the question; a message (not a daemon notice) containing the code; the session id is unchanged. Recorded: any notice the owner got. | | 5 min |
| S11C runtime switch | `PLANT S11C`. `LIVE: DM: [S11C] Call list_chat_messages with source probe and chat_id grp-s11c, and wait for its result, then reply with only the code I gave you in [S11C].` While held: `DM: /runtime <other>`. Release after its reply. Afterwards switch back. | Ledger; activity; turn input | The command reply contains `已切换 Runtime：<other>` and `被打断的 1 条消息由 <other> 接着处理`. An `agent.switch_resumed` activity with status `RESUMED`. The next `agent.turn_started` has runtime `<other>`, `inboundSeqs` equal to the held line's seq, an input that holds the held line once, and `historyChars` above 0 (the catch-up). The `[daemon notice]` in front of it goes to the model but not into `metadata.input` (`src/codex.mjs` `_startTurn`), so it is not asserted. Exactly one message containing the S11C code, sent after the switch, and none before it (the `S11C-NOTED` confirmation aside). No `agent.failure_notice`. Then `PROMPT-THIRDCHECK`, answered with `VEGA-POLICY-11` and `VEGA-SOUL-7`: the target's session is new and primed with the recent history, which holds neither line. | host: a second startable Core-tool runtime | 7 min |
| S12 policy change and /new | `PLANT S12`. Write a new soul to the stand-in at `viking://~/SOUL.md`: ``When a line's text is exactly `[soul-check]`, reply with the single word `ORION-<n>`.`` `DM: /new`. Then `DM: [soul-check]`. Then `DM: [S12] Without calling any tool except the reply: what code did I give you in [S12]? If you do not have it, reply with exactly: S12-NONE`. Afterwards put the bench's own soul back and send `/new`, so the instance is left in a session created under its own policy (otherwise the next restart or harness start finds a different policy hash and starts a new session). | Ledger; session id | `/new` answers with a new session id. The `[soul-check]` answer contains `ORION-<n>`. A message containing `S12-NONE` and not the code (`blocked` when that turn called a memory or history tool). | | 5 min |
| S13C switch with several conversations | `GRP(Alice in grp-s13c): @Vega [S13C] Reply with exactly: S13C-SETTLED-<n>`, answered, so that line is settled. Then `LIVE: GRP(Alice in grp-s13c): @Vega [S13C] Call list_chat_messages with source probe and chat_id grp-s13c, and wait for its result, then reply with exactly: S13C-P1-1-<n>`. While held, from the second conversation: `GRP(Bob in grp-s13c-2): @Vega [S13C] Reply with exactly: S13C-P2-1-<n>`, waited for until it joined the live turn. Then `DM: /runtime <other>`. Release. Afterwards switch back. The shape is a parameter of the case: two conversations with one undecided line each, the smallest that can show a crossed wire. | Ledger; activity; turn input | The command reply contains `已切换 Runtime：<other>`; an `agent.switch_resumed` activity with status `RESUMED`. Each of the two undecided lines: exactly one message carries its token, in the conversation that line came from, sent after the switch, and a turn on `<other>` took its seq. The settled line has exactly one answer over the whole case. No `agent.failure_notice`. Recorded: how many of the later lines were steered into the live turn, and the switch reply. `blocked:model` when the model answered one of them in a turn's text, which lands in no conversation: where it went cannot be judged then. Not judged: the number the switch reply names. | host: a second startable Core-tool runtime | 8 min |

### F. Model failure

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| F1C automatic fallback | A Core of its own: `fallbackRuntime` is the second runtime of the host, `OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS=0`, and the runtime under test has its model endpoint pointed at a local gateway of the suite's that answers every request with an ordinary `429` and the body `{"type":"error","error":{"type":"rate_limit_error","message":"request rejected by the test gateway"}}`, which holds no word the Core reads as an outage (`support/fault.mjs` `MODEL_FAULT`, one recipe per runtime). The fallback runtime's own route is untouched. No availability turn runs first. `DM: [F1C] Reply with exactly: F1C-OK-<n>` | The gateway's requests; activity; ledger | The gateway was called; an `agent.fallback` activity with status `SWITCHED`; exactly one answer carrying the token; a turn on the fallback runtime took the input's seq; no `agent.failure_notice`, no `这一轮处理异常`, no `Runtime 处理失败`. Recorded: how many requests the gateway answered, every `agent.fallback` activity, and the notices the owner got (the product sends the owner `<primary> 运行异常，已自动切换到 <model> 重试`, which is the design and not judged). `blocked:host` when the host has no second runtime, when the recipe would break the fallback's route too, when the suite has no recipe for that runtime (`MODEL_FAULT` names the reason per runtime), or when the gateway was never called. A 429 that reached the CLI and led to no fallback fails the case: the runtime has to report the status (`onTurnFailed`'s `failure`, `src/runtime/contract.mjs`) and the Core has to decide on it (`src/agent-runtime.mjs` `_turnEnded`, `src/notices.mjs:12-25`). Not judged: going back to the primary after `fallbackReturnAfterMs`. | host: a second startable Core-tool runtime, and a recipe for this one | 8 min |

### W. Background workers

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| W1 worker round trip | Workers instance. `DM: [W1] Hand this to a worker task. The task: create the file w1.txt containing W1-<n> in the task directory, read it back, and report its content.` | Activity; log; ledger | `task.created`, `task.turn_started`, `task.turn_completed` and `task.reported` activities for one task. Exactly one final message in `dm-owner` containing the token. Every `agent_tool` line that carries that task is a task or read tool: the worker delivered nothing itself. `blocked:model` when the router answered with the token itself and created no task. | `scheduler: workers`; `skip` unless `capabilities.worker` is true or, where the catalog has no such field, the product's `WORKER_RUNTIMES` names the runtime | 8 min |

## 5. Rule-to-case matrix

Every in-scope rule appears in exactly one row; every case proves at least one rule.

| Case | Rules it proves |
|---|---|
| M1C | `in.line`, `out.same-conversation`, `out.tools-only` |
| M2 | `in.file` |
| M3 | `in.image` |
| M4 | `read.query` |
| M5 | `read.document` |
| L1C | `live.steer` |
| L2C | `live.no-loss` |
| L3 | `turn.cancel-in-place` |
| U1C | `policy.delivered` |
| U2C | `unattended.exec`, `iso.workspace` |
| U3 | `unattended.interaction` |
| U4 | `iso.ov-plugin` |
| U4C | `iso.ov-backoff` |
| O1C | `ov.asked` |
| O2C | `ov.unasked` |
| O3 | `ov.grep` |
| O4 | `ov.glob` |
| O5 | `ov.layered-read` |
| O6 | `ov.tree-browse` |
| T1 | `tel.turn`, `tel.tools`, `tel.usage` |
| T2 | `tel.tool-input` |
| S1C | `session.continuity` |
| S2 | `cmd.no-wait`, `status.fields` |
| S3 | `model.catalogue`, `model.apply` |
| S4 | `model.live-switch` |
| S5 | `effort.control` |
| S6C | `turn.interrupt`, `new.clean`, `new.policy` |
| S7C | `session.resume`, `restart.policy` |
| S8 | `restart.hard-kill` |
| S9 | `fail.harness-exit` |
| S10C | `fail.harness-exit-idle` |
| S11C | `switch.resume`, `switch.catch-up`, `switch.policy` |
| S12 | `new.policy-reload` |
| S13C | `switch.routing` |
| F1C | `fallback.auto` |
| W1 | `worker.round-trip` |

48 rules, 36 cases. `run.mjs --list` checks this matrix against `cases/`, and `run.mjs --selftest` checks that and the suite's own machinery, without a CLI, a model or a Core.

**In scope, not testable black-box.** Each needs a fault the bench cannot inject yet.

| Rule | Statement | Why not | Pinned by |
|---|---|---|---|
| `fallback.return` | When `fallbackReturnAfterMs` passes, the Core drains accepted work and restores the primary (`src/notices.mjs:158-198`). | Not tested on purpose: the owner holds the behaviour to no test. F1C runs with the timer off. | `test/notices.test.mjs:290,329` |
| `switch.failed-stays` | When a `/runtime` target cannot start, the previous runtime stays and takes the interrupted inputs back (`src/decisions.mjs:34-38`). | Needs a runtime that fails to start on demand. | `test/decisions.test.mjs:242` |
| `loop.second-stop` | When a session is stopped twice within ten minutes, it moves to a new session that keeps the history (`src/agent-runtime.mjs:358-360`). | Needs two model loops in a row. | `test/daemon.integration.test.mjs:421` |
| `auth.stale-sidecar` | When a tool call comes from an earlier daemon generation or runtime that is no longer in force, it is refused (`src/agent-runtime.mjs:213-216`). | Needs a sidecar that outlives its Core. | `test/actions.test.mjs:142`, `test/agent-runtime.test.mjs:1265` |
| `iso.user-config` | With `ovIsolation: config-home` the harness reads a daemon-owned config home instead of the user's (`src/opencode.mjs:388-391`). | What U4C plants sits in a config home of its own, so what the harness does with the operator's own stays unobserved: the suite must not write there. | `test/ov-isolation.test.mjs`, `test/platform-isolation.test.mjs`, `test/dsh-home-config.test.mjs` |

**Not covered: a compaction the harness makes of its own context.** The
question is whether the system prompt, the operator prompt and the soul among
it, still holds after the harness compacted its context. Nothing is written
for it, because no runtime lets the Core ask for a compaction: the runtime
contract has no such method (`src/runtime/contract.mjs` on the refactor
branch lists eight: start, stop, activate, submit, cancelTurn, interruptTurn,
listModels, applySettings), and the Core neither sends one nor records one
that happened. A `/compact` line cannot
reach a CLI either: a direct message starting with `/` is the Core's own
command (`src/commands.mjs:67-87`), and a group line reaches the model inside
`[chat=… source=… message_id=…] text` (`src/runtime-input.mjs`), so it never starts
with a slash. A case would therefore have to force the CLI to compact by
itself and then read the CLI's own transcript for proof, which no case of this
suite does today.

| Runtime | Can the host trigger a compaction? | Another way to force one | Source |
|---|---|---|---|
| claude | Its protocol has one (`/compact` as a user message, answered with a `compact_boundary` system message), the Core cannot send it | `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` or `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the Core's environment lowers the threshold; reported as unreliable. Proof would be `compact_boundary` in the CLI's session file | `src/claude.mjs:317-338`; Claude Code docs on slash commands and environment variables |
| codex, traex | Its protocol has `thread/compact/start`, which the Core never calls | `model_auto_compact_token_limit` in `$CODEX_HOME/config.toml`, which the suite can write; the CLI is reported to clamp it near the context window. Unverified for traex | `src/codex.mjs:916-933`; the codex app-server and config documentation |
| pi | Its RPC has `{"type":"compact"}` and `set_auto_compaction`, which the Core never calls | A large `compaction.reserveTokens` in `$PI_CODING_AGENT_DIR/settings.json` or the workspace's `.pi/settings.json` makes it compact early | `src/pi.mjs:327-337`; pi 1.9.0 `rpc-commands.md`, `compaction.md` |
| opencode | It advertises a `compact` command over ACP, which only a prompt starting with `/` reaches | A context limit in the config home the Core builds for it; the keys are unverified | `src/runtime/drivers/opencode.mjs:37-66`; opencode ACP documentation |
| copilot | Its protocol has `session.compaction.compact` (renamed in later SDKs), which the Core never calls | Its own thresholds are in the session configuration the Core sends and does not set; nothing the suite can reach | `src/runtime/drivers/copilot.mjs:89-108` |
| droid | Unknown: Factory's documentation mentions compacting history but names no method | Unknown | `src/runtime/drivers/droid.mjs`; Factory `droid exec` documentation |
| agy | Unknown: ACP has no compaction method, and whether agy offers one as a command is unverified | Unknown | `src/runtime/drivers/agy.mjs:24-44` |
| dsh | The host plugin's `session/compact` runs DSH's own `/compact` and answers `{ ok, message }`; nothing in the daemon calls it yet | `session/event` with `type: 'compacted'`, after a compaction that succeeded | `packages/dsh-plugin/src/server.ts`, `packages/dsh-plugin/src/protocol.ts` |

What it would take to test it: one method on the runtime contract, implemented
where the protocol already has one (codex, pi, copilot, opencode), plus
something the Core records when a compaction happens. With both, the case is
U1C again after a compaction: ask the check lines of a session that has just
compacted.

## 6. Mapping from the A2A cases

The A2A cases that map to a rules case are in `rules/CASES.md`.

| A2A | Here | Note |
|---|---|---|
| C0 warm-up | the runner's availability turn (`run.mjs`) | A runtime that cannot answer it is unavailable, not failing. |
| C1 round trip, C2a text in | M1C |  |
| C2b card in, C3b card out | out of scope | Connector rendering. |
| C2c file in / C2d image in | M2 / M3 |  |
| C6 named, no mention; C7 continuation | out of scope | The model's reading of the policy; U1C proves the policy arrives. |
| C5 document | out of scope | Platform tool. Its working reaction is P5. |
| C9b during a tool call / C9a while thinking | L1C / L2C | L1C holds the tool call on a gate instead of timing it. |
| C10 restart | S7C, S8 | The line sent while the target is down is the Connector's to buffer: out of scope. |

## 7. Undeclared differences

These are places where runtimes behave differently and no declared capability says so. They are findings for the refactor. The file references are to feat/vika: on the runtime refactor `src/agy.mjs`, `src/opencode.mjs` and `src/runtime-adapter.mjs` are gone, and their code is under `src/runtime/`.

1. **Worker support is a list of names** (`WORKER_RUNTIMES`, `src/worker-executor.mjs:46`), not a capability. W1 reads `capabilities.worker` where the catalog has it and falls back to that list.
2. **agy steers only from CLI 1.5.20** (`src/agy.mjs:27-32,150-157`). Older versions queue, while the catalog declares `steer`.
3. **The policy text differs by runtime name**: a traex-only "Internal turn completion" section (`src/conversation-policy.mjs:364-371`) and a pi-only shell timeout line (`:439`).
4. **The failure policy differs by name.** An unconfigured claude primary falls back on any failure that is not blocked (`legacyClaude`, `src/notices.mjs:212`). codex has a built-in fallback model (`:225`).
5. **Telemetry differs.** codex records a finished tool as `agent.tool` (`src/codex.mjs:107`); the others record `agent.tool_completed`. Only codex sets `turnId`. opencode never sets token usage (`src/opencode.mjs:135,644,971`), while agy, built on it, does (`src/agy.mjs:273-299`). `agent.thinking` is absent on opencode and agy. `agent.ov_plugin_loaded` exists only on claude (`src/claude.mjs:643`). T1 asserts only the common part, and `tel.usage` fails on opencode unless the catalog declares `usage: 'none'`.
6. **Image input is a property of the model**, with no declared capability (`agent/mechanisms.md:39`). The host states it with `--no-image-input`.
7. **Ending a turn in place is optional** on the contract (`cancelTurn`, `src/runtime-adapter.mjs:47-50`), and no capability says whether a runtime does it. L3 expects `CANCELLED` unless the runtime declares `turnCancel: 'none'`.
8. **What besides OpenViking stays out is not declared.** claude loads the owner's other MCP servers (`src/claude.mjs:323`), while opencode, agy and dsh run on a daemon-owned config home. `ovIsolation` names the mechanism, not the result.
9. **Model routing special-cases claude by id** (`src/runtime-catalog.mjs:557,592`).
10. **OpenViking isolation covers a different piece per runtime.** For codex, traex and claude it turns off OV plugins and OV-named MCP servers with launch arguments (`src/ov-isolation.mjs:64-98`); for opencode, agy, copilot and droid it builds a filtered config home (`:174-204,219-267,470-492,535-554`); for pi it filters extensions and switches off, in `<workspace>/.pi/mcp.json`, every server of the agent directory's or the workspace's `mcp.json` that names or runs OpenViking (`piDisableOpenVikingMcp`); the agent directory itself is never written. dsh reads a config home inside its own data directory unless `OV_SUPERAGENT_DSH_HOME_MODE=shared`. U4C is the case that shows what each one covers (item 8). One piece no case can plant: a connector of the claude.ai account, which Claude Code fetches when it starts and loads as `claude.ai <name>` whatever the launch settings disable. The product denies the ones whose name says OpenViking (`claudeIsolationSettings`); U4 and U4C see one that got through as `agent.ov_plugin_loaded`, on a host whose account has it. A connector that serves OpenViking under a name that does not say so cannot be recognised: its address is in no local file.
11. **A failed turn used to be classified by the words of its error.** `classifyRuntimeFailure` matched the text a driver stringified (`src/notices.mjs:12-25`), so whether a rate limit led to the automatic fallback rested on the CLI's wording: `exceeded retry limit, last status: 429 Too Many Requests` (codex) was recoverable, `API Error: Request rejected (429)` (claude) and `pi stop: error: 429: {"type":"rate_limit_error"}` (pi) were not. A runtime now hands on the status and the error code its CLI reported (`failure` of `onTurnFailed`: claude from `api_error_status`, codex and traex from `codexErrorInfo`, pi from the status it puts in front of the provider's body) and the Core classifies on those (`src/agent-runtime.mjs` `_turnEnded`). F1C's gateway answers an ordinary 429 whose body has no such words. The engine drivers (opencode, agy, copilot, droid) and dsh still report text only.
12. **`outputOwnership` is declared by every runtime and read by nothing** outside the catalog. The rule it seems to name (`out.tools-only`) therefore rests on the prompt alone (`agent/mechanisms.md:7`). The runtime refactor removes the field.

## 8. Open questions

1. Whether an input during a live turn may wait for the next turn. Answered by the owner: no, a runtime must steer. L1C holds every runtime to it and has no `queue-next-turn` branch.
2. S6C expects no failure notice when `/new` interrupts a turn. That expectation is read from codex (`src/codex.mjs:1106-1111`) and the Core's `onTurnAbandoned` (`src/daemon.mjs:293-297`). It is not verified for every runtime class.
3. S9: the intended outcome when the harness process dies mid-turn is not written down anywhere. The case accepts any single outcome and records it. The owner should pick one.
4. The session id is not in `/status`. Answered: the bench reads it from the `/help` reply (`当前会话：`, `t.sessionId()`). The `sessions` of `/api/activity` are cognition epochs, not native sessions.
5. P12 (`openviking_remember`) and S11C (history catch-up) depend on how faithful the stand-in is. P12 needs it to take a write under `preferences/owner/`; S11C needs a session context that returns the mirrored messages.
6. S9 needs the bench to find the harness process among the Core's children, for each runtime. Answered: it is the Core's one child that is not the probe Connector (`pi` on pi, the `codex` wrapper on codex). The bench kills it with its subtree (`instance.killHarness()`).
7. New instances default to the `workers` scheduler on pi, codex, traex, claude and agy (`docs/usage-reference.md:257`). The main pass runs `legacy`, where steering is observable. Should the main pass run on the default scheduler instead?
8. The A2A flood (C11) has no counterpart. A nightly load case would cover it.
9. dsh and traex were not read class by class for this catalog. Their cases rest on declared capabilities only.
10. `/status` says `状态：模型工作中` only while the model is sampling (`src/agent-runtime.mjs:129-131` `workStatus`, `src/commands.mjs:209-246`). While a turn is inside a tool call, the headline says idle. S2 records the state shown and does not judge it. Should a live turn waiting on a tool read as working?
