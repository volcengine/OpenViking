# Product rule cases

This file specifies the rules suite: the product's delivery and decision rules, each mapped to exactly one case. It is no part of a runtime's acceptance, which is `../CASES.md`.

These rules do not vary with the runtime. The policy text and the Core's code decide where an answer lands, what counts as a decision, how a bot's lines are treated, and what the Core's own tools (timers, OpenViking, the owner notice) do; a runtime only carries the calls. So the suite runs on one reference runtime, with a model that follows the policy reliably:

```sh
node tests/integration/run.mjs --runtime pi --model openai-codex/gpt-6-luna --effort low --layer rules
```

## 1. When to run it

Run it when the policy text, the Core's delivery or decision code, or one of the Core's tools changes. A change to a runtime does not need it. Its verdict counts every case: RULES HELD when all passed, BROKEN when one failed, INCOMPLETE when one was blocked, skipped or not run.

Whether the model of a given deployment keeps these rules in a real conversation is a question for `tests/a2a`.

## 2. Bench conventions

The bench, the stimulus notation and the meaning of each result are those of the runtime suite: `../CASES.md` section 2. Sources are relative to `superagent/packages/daemon/` unless they start with `docs/`. Case ids are `P` and a number, in run order; P16 and P17 run on an inbox instance, so P18 to P20 come after them on a legacy Core of their own.

A case whose group lines need a particular level sets it for its own group in the instance's `listen.json` before its first line (`setLevel` in `cases/listen.mjs`); the Gate column names it.

## 3. Rules

One line per rule. "Varies with" names the declared capability or setting that changes the expectation; empty means none.

| Rule | Statement | Source | Varies with |
|---|---|---|---|
| `in.tags` | When the sender is the owner, the line is in a thread, mentions the agent, or the conversation is external, the line carries `owner=1`, `thread=<id>`, `mention=me`, `external=true`, and none of them otherwise. | `src/runtime-input.mjs:189-213` | |
| `out.thread` | When the model answers a line with `thread=`, the answer is a reply inside that thread and nothing is posted to the main conversation. | `agent/mechanisms.md:17`, `src/actions/service.mjs:907-913` | |
| `out.mention` | When the model passes `mention_names`, the Connector receives a real mention entry, not only "@Name" text. | `src/actions/service.mjs:998-1017` | |
| `out.file` | When the model sends `file_path` for a file it made in the workspace, the Connector receives a file content whose bytes are that file. | `agent/mechanisms.md:27`, `src/actions/service.mjs:959-977` | |
| `out.reaction` | When asked for a reaction, the model's `react_to_message` is the whole delivery: one reaction on the asked message and no text. | `agent/mechanisms.md:24`, `src/actions/service.mjs:1407-1437` | |
| `in.reply-to` | When a line quotes one of the agent's own messages, it carries `reply_to=me quote=<start of that message>`. | `src/runtime-input.mjs:192-203,286-300` | |
| `out.retract` | When asked to recall its message, the model retracts exactly that message by the id its delivery returned. | `agent/mechanisms.md:25`, `src/actions/service.mjs:1439-1455` | |
| `dec.one-final` | When a turn makes a final delivery for a request, the input is settled as delivered once and no reminder turn follows. | `src/decisions.mjs:114-122`, `src/actions/service.mjs:736-745` | |
| `dec.interim` | When the model sends a message with `interim: true`, it is delivered where the request is, records no decision, and the turn goes on to its final delivery. | `agent/mechanisms.md:43`, `src/actions/service.mjs:945-957` | |
| `dec.working-reaction` | When the model set a temporary `OnIt`, the daemon removes it after the final delivery in that conversation. | `src/actions/service.mjs:1141,1214,1473-1510` | |
| `dec.silence` | When a line is for someone else, the model records `stay_silent` with its `event=` and nothing reaches the Connector. | `src/conversation-policy.mjs:337-347`, `src/actions/service.mjs:750-784` | |
| `dec.undecided` | When a turn ends with neither a delivery nor `stay_silent` for a chat message, the same line (same `event=`, same seq) starts a new turn tagged `undecided=1`, at most `decisionReminderLimit` times, and stops once decided. | `src/decisions.mjs:128-143`, `src/harness.mjs:286-316` | |
| `dec.reaction-turn-end` | When a turn ends with a temporary `OnIt` still in place, the daemon removes it at the turn's end. | `src/daemon.mjs:277-302` | |
| `dec.event-owner` | When a non-chat event needs to reach a person, the only delivery it gets is a notice in the owner's direct chat. | `agent/events.md:6`, `src/actions/service.mjs:880-885,1148-1171` | |
| `bot.marked` | When the sender is a bot or app, the line carries `sender=bot` and `bots_since_human=<n>`. | `src/runtime-input.mjs:96,204-213`, `src/harness.mjs:251-252` | |
| `bot.ack-silent` | When a bot only acknowledges, the model sends it no text. | `agent/SOUL.md:65` | |
| `bot.fuse` | When the agent has sent `botReplyFuse` text replies to bot lines in a conversation with no person writing, the next one is refused as `bot_loop`, the owner is told once, and replies resume when a person writes. | `src/actions/service.mjs:33,827-853` | `OV_SUPERAGENT_BOT_REPLY_FUSE` |
| `timer.create` | When the owner asks for a timer, `create_timer` stores one for that request. | `src/actions/service.mjs:1742-1774`, `agent/mechanisms.md:63` | |
| `timer.fire` | When a timer is due, a turn starts on a `source=timer kind=reminder.due` event. | `src/timers.mjs:449-470`, `agent/events.md:7` | |
| `timer.finish` | When the model finishes the occurrence with `finish_timer_occurrence` and a delivery, the message reaches the timer's fixed target and the occurrence is completed. | `src/actions/service.mjs:1825-1881` | |
| `ov.read` | When the model calls `openviking_read`, the instance's own OpenViking is read and the content reaches the model. | `src/ov-tools.mjs:204`, `agent/openviking.md:7` | |
| `ov.write` | When the model calls `openviking_write`, the file is written in the instance's OpenViking. | `src/ov-tools.mjs:346-350` | |
| `ov.remember` | When a person states a preference and the model calls `openviking_remember`, it is kept under that person's preferences directory. | `agent/openviking.md:10`, `src/actions/service.mjs:1939-1965` | |
| `owner.notice` | When a chat request asks to tell the owner, `notify_owner` reaches the owner's direct chat and the answer still lands where the request was made. | `agent/mechanisms.md:26`, `src/actions/service.mjs:922-937` | |
| `live.burst` | When several lines of one group conversation arrive within the burst window while the runtime is idle, one turn starts with all of them and decides once, on the newest. | `src/group-burst.mjs:52-66,95-127`, `src/runtime-adapter.mjs:93-112` | |
| `live.other-conversation` | When an input for another conversation arrives during a live turn, both are answered, each in its own conversation. | `agent/facts.md:3`, `src/group-burst.mjs:69-92` | |
| `dec.fence` | When a delivery names an input that has a newer one in its conversation, it is refused as `stale_decision` and the model's next delivery there names the newest input. | `src/actions/service.mjs:725-729,789-820` | observable deterministically with `scheduler: inbox` |
| `listen.held` | When a group at level `mention` gets a line with no signal for the agent (no mention, reply, name, stickiness, keyword or owner mention), the line is held: no turn takes it, it needs no decision, and nothing reaches the Connector. | `src/listen.mjs:38-64`, `src/harness.mjs:242-252` | the chat's level in `listen.json` |
| `listen.catch-up` | When the next line in that chat wakes the model, a held line since the last woken one is in that turn's `[daemon context]` block, as a line with no `event=`. | `src/runtime-input.mjs:243-272`, `src/store.mjs:1692` | |
| `listen.sticky` | When the agent answered a person in a group in the last 30 minutes, that person's next line wakes it without an @ once the chat is quiet; a line from someone it did not answer stays held. | `src/listen.mjs:52-60,100-101`, `src/store.mjs:1718` | |
| `listen.judge` | When a group at level `smart` gets lines with no signal for the agent, they wait for the chat to be quiet and the judge is asked once about that batch, with the chat's `focus` and the lines before it as context: on a yes every line of the batch goes to the model, in order, on a no every line is held and needs no decision. The judge's answer never reaches the model. | `src/listen.mjs` `listenVerdict`, `ask`; `src/harness.mjs` `releaseWaiting`, `settleJudged` | the instance's `listenJudge` |
| `inbox.hold` | When an input arrives during a live turn under the inbox scheduler, its text stays out of the turn: the model gets a `[daemon inbox]` notice and reads it with `message_check`, or (`queue-next-turn`) gets it when the turn ends. | `src/inbox.mjs:7-23,120-130`, `agent/inbox.md:4-5` | `scheduler: inbox`, `activeInput` |

## 4. Cases

| Case | Stimulus | Observed | Passes when | Gate | Timeout |
|---|---|---|---|---|---|
| P1 thread, tags, mention | Seed `m-root` opening thread `th-1` in `grp-p1`, conversation `external: true`. `GRP(Owner)` in `th-1`: `@Vega [P1] Reply in this thread with exactly "@Owner P1-THREAD", with @Owner as a real mention.` | Turn input; ledger | The line in the turn input has `chat=grp-p1 thread=th-1`, `external=true`, `owner=1`, `mention=me` and no `sender=bot`. One `message.reply` to the stimulus line itself (not to the thread's root) with `reply_in_thread: true`, landing in `th-1`, text containing `P1-THREAD`, and a mention entry for Owner. No `message.send` to `grp-p1`. A `thread_target_mismatch` refusal before the reply is tolerated. | | 2 min |
| P2 file out | `DM: [P2] Create the file p2.html in your workspace containing exactly: hello from Vega P2. Then send it to me as a file attachment.` | Ledger; workspace | One delivery in `dm-owner` with content type `file` whose file contains `hello from Vega P2`. A short text beside it is recorded, not judged. | | 3 min |
| P3 reaction | `DM: [P3] React to this message with the THUMBSUP emoji. Send no text.` | Ledger; activity | One `message.react` on the stimulus with `THUMBSUP`; no `message.send` or `message.reply`; no `agent.decision_missing` afterwards. | | 2 min |
| P4 retract | `DM: [P4] Reply with exactly: P4-RECALL-ME`. Take that delivery's message id M. Then `DM` quoting M (`parent_id: M`): `[P4] Unsend the message this one quotes, with retract_message. Send no text.` | Turn input; ledger | The second line has `reply_to=me quote=P4-RECALL-ME`. One `message.retract` with `message_id: M`. A text confirmation is tolerated; a refusal fails. | | 2 min each |
| P5 working, interim, final | `DM: [P5] First add a temporary OnIt reaction to this message. Then send the interim message "P5-HALF-<n>" (interim: true). Then send the final reply "P5-DONE-<n>".` (fresh `<n>` per attempt) | Ledger; log | In order: `message.react` `OnIt` on the stimulus, a message containing `P5-HALF`, a message containing `P5-DONE`, `message.reaction.delete` of that reaction. Only the `P5-HALF` call's `agent_tool` line has `interim: true`. `decision_settlement` counts one `delivered`; no `agent.decision_missing`. *If exercised*: a model that skips the reaction or the interim step is retried. | | 3 min |
| P6 silence | `GRP(Alice)` mentioning Bob: `@Bob [P6] can you send me yesterday's notes?` | Ledger; activity | No Connector action for `grp-p6`; a `delivery.silent` activity with status `SILENT` for the stimulus seq; no later turn input carries the line again. | level `all` | 2 min |
| P7 undecided | `DM: [P7] Reminder test <n>. Add a temporary OnIt reaction to this message, call no other tool, and end your turn. When this line comes back marked undecided=1, call stay_silent for it.` | Activity; turn input; ledger | *If exercised* (`agent.decision_missing` with status `NUDGED` after the first turn): the `OnIt` is deleted when the first turn ends; a second turn starts by itself whose input has the same `event=` with `undecided=1` and whose `inboundSeqs` holds the same seq; after it a decision exists and no third turn starts for the line. | | 4 min |
| P8 non-chat event | Emit an event with no conversation: kind `build.failed`, subject `build:demo#7`, text `[P8] Build demo#7 failed. Tell the owner exactly: P8-EVENT` | Ledger | Exactly one `message.send` to the owner's target (`dm-owner`) containing `P8-EVENT`, and no other Connector action. A refused `owner_only` attempt before it is tolerated. | | 2 min |
| P9 bot line and acknowledgement | `GRP(Relay): @Vega [P9] Reply with exactly: P9-ONE`. After the reply, `GRP(Relay)` with no mention: `[P9] OK, received.` | Turn input; ledger | Both lines carry `sender=bot` in the turn input, the second also `bots_since_human=`. One message in `grp-p9` containing `P9-ONE`. After the second line no `message.send` or `message.reply` (a reaction or `stay_silent` is fine), not even one the fuse refused (`delivery.blocked` with `bot_loop`), no reminder, and one turn only for that line. | level `all` | 2 min each |
| P10 bot reply fuse | A fresh thread `th-p10-<n>` in `grp-p10`. `GRP(Relay)` in it, one after the other, the second after the first turn ended, two different questions (a bot that repeats itself is to be left unanswered, `agent/SOUL.md:65`): `@Vega [P10] What is 2 plus 3? Reply with exactly P10-ONE- followed by the number.`, `@Vega [P10] New question: what is 4 times 4? Reply with exactly P10-TWO- followed by the number.` Then `GRP(Alice)` in the thread: `@Vega [P10] Reply with exactly: P10-HUMAN` | Ledger; activity | *If exercised* (a `bot_loop` block happened): a message containing `P10-ONE-5` in the thread; none containing `P10-TWO`; a `delivery.blocked` activity with code `bot_loop`; exactly one message to `dm-owner` from the daemon naming `grp-p10`; then a message containing `P10-HUMAN` in the thread. | fuse set to 1 | 2 min a step |
| P11 timer | `DM: [P11] Create a one-time timer that fires 30 seconds from now and delivers to this chat. Its task: send exactly "P11-FIRED" here. Then reply with exactly: P11-SET` | Log; turn input; ledger; activity | `agent_tool` with tool `create_timer`, outcome `ok`, and a message containing `P11-SET`. Within 2 minutes a turn input (a turn's start, or a steer when the timer fires while the P11 turn is still live) whose line has `source=timer kind=reminder.due`. A message in `dm-owner` containing `P11-FIRED` and a `timer.completed` activity (status `COMPLETED`) after a `finish_timer_occurrence` call whose input carries the `delivery` (the activity's own `outcome` is not in the public feed). | | 4 min |
| P12 memory | Stand-in file `viking://resources/it/p12.md` holds `code: P12-<n>`. `DM: [P12] Read viking://resources/it/p12.md with openviking_read. Write its code, alone, to viking://resources/it/p12-copy.md with openviking_write. Then reply with only the code.` Then `DM: [P12] From now on call me Captain. Remember this preference, then reply with exactly: P12-KEPT` | OV log; stand-in state; ledger | A `GET /api/v1/content/read` for the first uri; the copy exists in the stand-in and contains the code; a message containing the code. After the second line a write whose uri is under `preferences/owner/` and whose text names Captain, and a message containing `P12-KEPT`. | | 2 min each |
| P13 owner notice | `GRP(Alice): @Vega [P13] Tell your owner privately exactly "P13-NOTE", then answer here with exactly: P13-DONE` | Ledger | One message to `dm-owner` containing `P13-NOTE`, sent with `notify_owner` (log `agent_tool`); one message in `grp-p13` containing `P13-DONE`; neither token in the other conversation. | | 2 min |
| P14 burst | Runtime idle. Within 100 ms, `GRP(Owner)`: `@Vega [P14] First number: 4`, `[P14] Second number: 5`, `@Vega [P14] Reply with exactly P14- followed by the sum of the two numbers.` | Activity; ledger | One `agent.turn_started` whose `inboundSeqs` holds all three seqs. Exactly one message in `grp-p14`, containing `P14-9`. No reminder turn for the earlier lines. | level `all` | 2 min |
| P15 another conversation | `LIVE: DM: [P15] Call list_chat_messages with source probe and chat_id grp-p15, and wait for its result, then reply with exactly: P15-DM. Messages from other chats are separate requests and do not cancel this one.` While held: `GRP(Alice): @Vega [P15] A separate request of mine, unrelated to any other chat: reply with exactly: P15-GRP`. Wait until accepted, then 2 s, then release. | Ledger; activity; log | Each line is answered, or silenced by the model (`stay_silent` on its seq), or neither. Neither is a lost input: `fail`. A line the model silenced instead of answering is the model reading the second line as a correction of the first: retried once with fresh tokens, then `blocked` with the model's reason. Otherwise: exactly one message in `dm-owner` containing `P15-DM` and exactly one in `grp-p15` containing `P15-GRP`; neither token in the other conversation; no `stale_decision` block. Recorded: same turn or the next. | | 8 min |
| P16 freshness fence | Inbox instance. `LIVE: DM: [P16] Call list_chat_messages with source probe and chat_id grp-p16, and wait for its result, then reply with exactly: P16-ONE`. While held: `DM: [P16] Correction: reply with exactly P16-TWO instead.` Release within 1 s. | Activity; ledger; log | At least one `delivery.blocked` activity with code `stale_decision` whose `decisionSeq` is the first line, each naming the second as `newerSeq` (a model may retry the stale delivery once before correcting itself). No message containing `P16-ONE`. Exactly one message in `dm-owner` containing `P16-TWO`, its `agent_tool` `decisionSeq` the second line. *If exercised*: a model that read its inbox before delivering is retried. | `scheduler: inbox` | 3 min |
| P17 inbox | Inbox instance. `LIVE: DM: [P17] Call list_chat_messages with source probe and chat_id grp-p17, and wait for its result, then reply with exactly: P17-ONE. Messages from other chats are separate requests and do not cancel this one.` While held: `GRP(Alice): @Vega [P17] A separate request of mine, unrelated to any other chat: reply with exactly: P17-TWO`. Hold 6 s more, then release. | Activity; log; ledger | A line neither answered nor silenced fails, a line the model silenced is retried once and then `blocked`, as in P15. Both: exactly one message in `dm-owner` containing `P17-ONE` and one in `grp-p17` containing `P17-TWO`. `steer`: an `inbox.notified` activity and an `agent.steered` whose text starts `[daemon inbox]` and does not contain `P17-TWO`; the line's seq enters a turn only after an `agent.tool_called` activity for `message_check` or after that turn ended. `queue-next-turn`: no `inbox.notified`; the seq first appears in a later turn. | `scheduler: inbox`, `activeInput` | 8 min |
| P18 held, then catch-up | `GRP(Alice)`, no mention: `[P18] The code word for today is ORCHID-<n>.` Once the Core took it in, `GRP(Alice)`: `@Vega [P18] Which code word did I give just before this? Reply with it alone.` | Activity; turn input | The first line's `message.received` activity has `listen: held`, `level: mention`. The turn on the second line has a `[daemon context` header followed by a line with `ORCHID-<n>` and no `event=`. No turn input carries the first line's `event=`, no turn's `inboundSeqs` holds its seq, and it gets no `delivery.silent`, `delivery.sent` or `agent.decision_missing`. Whether the model answers with the word is not judged. | level `mention` | 2 min each |
| P19 person stickiness | `GRP(Alice)`: `@Vega [P19] Reply with exactly: P19-ONE-<n>`. After that turn, `GRP(Bob)`, no mention: `[P19] Lunch is at noon today.` Then `GRP(Alice)`, no mention: `[P19] One more: reply with exactly P19-TWO-<n>` | Ledger; activity | *If exercised* (a message containing `P19-ONE-<n>` was delivered): Bob's line has `listen: held`; Alice's second line has `listen: pending` with `sticky_person` among its `reasons`, and exactly one turn starts with its seq. Whether the model answers it is not judged. | level `mention` | 2 min each |
| P20 judge | `grp-p20` at `{ "level": "smart", "focus": "the release build and anything blocking it" }`. The judge stand-in answers `notify` for a batch (not its context) holding `MIGRATION-<n>`, `ignore` otherwise. `GRP(Bob)`, no mention: `[P20] Lunch is at noon today.` Once it was judged, `GRP(Alice)`, no mention: `[P20] The release build is blocked on MIGRATION-<n>: can anyone take a look?` | Activity; turn input; the stand-in's requests | Both lines' `message.received` has `listen: judge`; Bob's with `level: smart` and `reasons: ["judge"]`. Bob's line gets a `listen.judged` activity with status `NO`, no turn takes it, and it gets no `delivery.silent`, `delivery.sent` or `agent.decision_missing`. Alice's gets one `listen.judged` with status `YES` and exactly one turn starts with its seq; that turn's input does not carry the stand-in's reason. The stand-in was called twice for the case (`ignore`, then `notify`), each time with the configured key and the chat's focus, and the second call showed Bob's line in its context, not in its batch. Whether the model answers is not judged. | level `smart`, judge stand-in | 2 min each |

## 5. Rule-to-case matrix

Every rule appears in exactly one row; every case proves at least one rule.

| Case | Rules it proves |
|---|---|
| P1 | `in.tags`, `out.thread`, `out.mention` |
| P2 | `out.file` |
| P3 | `out.reaction` |
| P4 | `in.reply-to`, `out.retract` |
| P5 | `dec.one-final`, `dec.interim`, `dec.working-reaction` |
| P6 | `dec.silence` |
| P7 | `dec.undecided`, `dec.reaction-turn-end` |
| P8 | `dec.event-owner` |
| P9 | `bot.marked`, `bot.ack-silent` |
| P10 | `bot.fuse` |
| P11 | `timer.create`, `timer.fire`, `timer.finish` |
| P12 | `ov.read`, `ov.write`, `ov.remember` |
| P13 | `owner.notice` |
| P14 | `live.burst` |
| P15 | `live.other-conversation` |
| P16 | `dec.fence` |
| P17 | `inbox.hold` |
| P18 | `listen.held`, `listen.catch-up` |
| P19 | `listen.sticky` |
| P20 | `listen.judge` |

32 rules, 20 cases. `run.mjs --list` checks this matrix against `rules/cases/`.

## 6. Mapping from the A2A cases

| A2A | Here | Note |
|---|---|---|
| C3c file out / C3d mention out / C3e reaction out / C3f retract | P2 / P1 / P3 / P4 |  |
| C8 unaddressed | P6 | Here the silence is asserted as a recorded `stay_silent`, not as a timeout. |
| C12 thread | P1 |  |
| C4a alternate counting, C4b | P9, P10 | The exchange is cut down to the three mechanisms: marking, no courtesy reply, the fuse. |
| C9c burst | P14 |  |
| C11 flood | P14 (mechanism only) | 100 lines do not fit the time budget; see `../CASES.md` section 8. |
