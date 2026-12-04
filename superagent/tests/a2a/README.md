# A2A test

[Overview](../../README.md) · [Cases](cases.md)

The A2A (agent-to-agent) test checks a deployed bot in a real Feishu/Lark group, the way its users meet it. A judge sends the bot a fixed set of messages and records what comes back. Run it to accept a new deployment, or to compare several bots in the same group.

This page is for two readers. The person who asks for a round reads [Running a round](#running-a-round). The judge, an agent of any platform or a person, reads [Judging a round](#judging-a-round) and follows [`cases.md`](cases.md).

## What it checks

The test judges the mechanism, never the quality of an answer. For example:

- Did the input get in? A code from a text file comes back character for character.
- Did the target answer once, and in the right place? A question in a thread gets one reply in that thread.
- Do cards, files, images, mentions, reactions and threads work in both directions?
- Is a message sent during a live turn absorbed into that turn?
- Does the target stay quiet when a line is not for it?
- Does it survive a restart and a flood of 100 messages?

The bot under test is called the target. For now the test assumes Feishu/Lark.

## A2A and the integration suite

| | `tests/integration` | `tests/a2a` |
|---|---|---|
| Tests | an agent runtime behind the Core | a deployed bot: connector, runtime, prompt and platform permissions together |
| Through | a generic probe connector, no IM | a real Feishu/Lark group |
| Run by | a script, unattended | a judge following this page, with a person for two cases |
| Use it to | accept a runtime or a change to the runtime layer | accept a deployment, or compare bots in the same group |

The integration suite checks a runtime's mechanisms and the Core's interaction rules without an IM. A2A repeats the rules a user can see, over a real IM. It also covers what only an IM has: cards, attachments, images, mentions, quotes, threads, reactions, a platform tool (creating a document), and other bots in the same room.

## What is here

| File | Purpose |
|---|---|
| [`cases.md`](cases.md) | The cases: stimulus, pass criterion, timeout, and the results table. |
| `scripts/fixtures.mjs` | Generates a round's inputs with fresh codes: a card, a text file, an image, and `expected.json`. |
| `scripts/transcript.mjs` | Prints a round from the group's history: every message, and per case the number of replies and the seconds to the first one. Read-only, needs `lark-cli`. |
| `scripts/flood.sh` | Case C11: sends 100 numbered messages and an END marker. A person runs it with their own `lark-cli` login. |

## Running a round

1. Put the judge and the target in one group. Use a group kept for testing, so the noise stays away from people.
2. Ask the judge to run the round and point it at this directory. For example: "Run the A2A test on `<bot>` in `<group>`, round `R1`". Ask a SuperAgent judge in a direct chat, not in the test group; [SuperAgent specifics](#superagent-specifics) says why.
3. The judge generates the fixtures and runs the cases in order. It writes the results to `a2a/<round>/results.md` in its workspace.
4. Stay reachable. The judge may ask you for three things:
   - Post any line in the group. A SuperAgent target stops answering bots after a while; see [SuperAgent specifics](#superagent-specifics).
   - C10: restart the target on its machine.
   - C11: run `bash scripts/flood.sh <chat_id>`.
5. The judge posts a summary in the group. It answers you with the result and the path of the results file. To attach the evidence, run `node scripts/transcript.mjs --chat <chat_id> --start <ISO time>`.

A round can run without a person. Sections A to E then run until the target's fuse stops it. C10, C11 and the cases left over are reported as `blocked`.

## Judging a round

The judge needs to send text, a card, a file and an image to the group. It also needs to mention one member, reply in a thread and read the group's history.

### Before the round

1. Get three things from whoever asked: the target's display name, the test group, and a round id. Round ids are `R1`, `R2`, and so on; continue the numbering of earlier rounds. If several groups match the name, ask which one.
2. Pick an output directory your file-sending tool can read from, for example `<workspace>/a2a/<round>`. A file your tool cannot reach is a problem with your setup, not a failure of the target.
3. Generate this round's inputs there:
   `node <this directory>/scripts/fixtures.mjs --out <workspace>/a2a/<round> --target <name> --round <round>`
   The codes are new each time, so the target cannot answer from an earlier round. Read `expected.json` from that directory.
4. Start the results file `<workspace>/a2a/<round>/results.md` with the table at the end of `cases.md`.

### Sending

- Mention only the target, once, with a real mention. A message that mentions two bots cannot be attributed.
- Put the case tag in every stimulus, as `cases.md` writes it.
- Send every stimulus to the main chat as a new message, unless the case says to quote or to use a thread.
- Only C12 goes into a thread. The case after it starts in the main chat again. All three steps of C4a stay in the main chat.
- C12 needs a thread on your own C1 stimulus. If your tools can only reply to a recent message, open the thread on your latest stimulus instead, and say so in the note.
- The card, the file and the image of a case carry no mention. Send each first. Then send the question as a separate message that mentions the target and says "上一条".
- Send no mention in C6, C8, the continuations of C4a, and all of C9c.
- Send the card of C2b with `c2b-card.json` as the card body (Card 2.0). Send the files of C2c and C2d as files.

### Waiting

Every case has a timeout in `cases.md`. Never let the round hang on a reply that may not come. When the timeout passes with no reply, record the case and go on. The case fails, except C8, which expects silence and passes.

Without a timer, note when you sent the stimulus. Once the timeout has passed, read the group's history and judge from what is there. After an interruption, read the history again rather than trust what you remember. `scripts/transcript.mjs` shows what arrived and when.

Three cases depend on timing:

- C9b: send the supplement when the working reaction appears on your C5 message. If none appears, send it about ten seconds after C5.
- C9a and C9c: send the messages of the case in one batch of tool calls, not one per turn. A judge that thinks between two sends puts seconds between them, and the target may already have answered the first.
- Afterwards, check the gaps with `scripts/transcript.mjs`. Suppose more than about three seconds separate two messages of the case and the target answered twice. Then the try is yours to repeat, once, with a new subject. Both tries go in the note.

### Judging

- Compare a code or a number with `expected.json` character by character. A similar word is a failure: MARBLE-56 for MANGO-56 means the input did not arrive intact.
- Judge the mechanism only. A wrong fact, an awkward sentence or an extra polite line is not a failure.
- These are failures: a missing reply, a second result, a reply in the wrong chat or thread, an unreadable attachment, a lost mid-turn input, an error message, a reply where silence was due.
- If the reply shows the input arrived but the model misread the instruction, rephrase once and judge the second attempt. Write "rephrased" in the note.
- A target that does not answer because its prompt tells it to skip that kind of line still fails. The input arrived and the product did not respond. Put the reason in the note.
- Silence passes only once the timeout has run out.
- For a document, open the link. Check the content, and check that the requester can read it. A reply that says "created" proves nothing.
- For a file, download it and read it.
- A missing platform permission fails the case. Examples are an error `230027`, or a missing `docx:document:create` or `drive:file:upload` scope. Name the scope in the note. Tell the target's owner in the group, so the scope can be granted and the case re-run.
- Record the latency of each case. Run `node <this directory>/scripts/transcript.mjs --chat <chat id> --start <round start, ISO>`. It prints the round's messages. For each tag it prints how many replies followed and the seconds between your last stimulus and the first reply. Use it as the evidence for the results file.

### When a person has to step in

- Bot-to-bot limits. Your own platform may limit how many bot messages you can exchange. Find out what that limit is before the round. A SuperAgent target has a fuse of its own; see [SuperAgent specifics](#superagent-specifics).
- C10 needs the target's owner on its machine. A bot cannot run slash commands on another bot.
- C11 needs a person to run `scripts/flood.sh` with their own login. Do not send those lines yourself.
- If the target never answers C0, it is probably a deployment that drops bot messages. Stop, and tell the requester that a person has to send its inputs while you judge.

### After the round

1. Complete `results.md`. Every case has a row. Every row that is not `pass` says what happened.
2. Post one summary in the test group:
   - the counts of passed, failed and blocked cases;
   - each failure in one line, with what was observed;
   - what a person still has to do: C10, C11, permissions.
3. Answer the requester where they asked, with the same summary and the path of the results file.
4. If you had to skip a step of this page, or do it differently, write that down. It is a finding about this test, and it goes in the summary.
5. A scenario the cases do not cover goes into `cases.md` first, with its own id. It runs from the next round on.

## SuperAgent specifics

This section only matters when the judge or the target is a SuperAgent.

**Ask from a direct chat.** A SuperAgent judge decides each send on an input, its `decision_id`. Send every stimulus with `send_message`, or `reply_message` where a case says quote or thread. Pass as `decision_id` the `event=` of the message that asked for the round. If that person wrote again in the same chat, pass their newest `event=` and name the original as `response_to_id`.

Each reply of the target arrives as an input with `sender=bot`. Read it, judge it, and close it with `stay_silent`. Never decide a stimulus on a bot's message: it counts toward the judge's own bot reply fuse and stops the round after 20.

This only works when the request came from another chat, normally the requester's direct chat. If the request was made in the test group itself, the target's replies make it stale. The judge then has to decide on the target's messages, and its fuse stops it after 20 answers. Say so up front, and ask to be asked from a direct chat.

**Bot reply fuse on the target.** A SuperAgent target stops after it has answered 20 bot messages in a chat with no person writing there. Its owner is told. A full round is about 20 answers. Two ways around it:

- If a person is around, the judge asks them to post any line in the group after section B.
- The target's owner can raise `OV_SUPERAGENT_BOT_REPLY_FUSE` on the target for the test.

If nobody is around, run until the target stops. Record the rest as `blocked (bot reply fuse)`.

**Timeouts with `create_timer`.** Before waiting for a reply, arm the case's timeout:

- a `once` schedule with `max_runs: 1`;
- delivery to the owner;
- the case id in the title;
- the same `decision_id` as the stimuli.

When the reply comes first, `cancel_timer`. When the timer fires first, finish it with `finish_timer_occurrence` and no delivery, then record the case. Keep one such timer at a time. The Core holds one timer per decision event: a second `create_timer` on that event, while the first exists, returns the first.

**Tool names.** Mention the target with `mention_names`. Open the C12 thread with `reply_in_thread`. Send the C2c and C2d files with `file_path`; files are sent by workspace path, so the fixtures go inside the workspace. Find the group with `list_chats`. Read a file the target sends with `get_message_media`. A real mention of the judge arrives with `mention=me`.

**C11.** A SuperAgent judge's messages only go out through its delivery tools, so it cannot run `flood.sh` itself.

## Reading the result

Each case is `pass`, `fail`, `blocked` or `not-run`, with the latency of the first reply and a note. Two rules settle the cases people argue about:

- The target received a line and chose not to answer, because its prompt told it to. The case fails. The note says the input arrived and names the reason. The product did not respond, whatever the layer.
- A platform permission is missing. The case fails too. The note names the scope, so that it can be granted and the case re-run.

## Limits

- Feishu/Lark only. The stimuli are in Chinese.
- A bot cannot run slash commands on another bot. So `/new`, `/model`, `/runtime` and the restart in C10 need the target's owner. The integration suite covers those commands.
- A bot cannot open a direct chat with a bot, so every case runs in a group.
- A judge cannot drive a deployment that drops bot messages. A person sends its inputs and the judge only judges (C4b).
- Not covered yet: document comments, choice cards (they need a person to click), voice and video.
