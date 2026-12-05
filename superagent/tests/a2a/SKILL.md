---
name: a2a-test
description: Run the SuperAgent A2A (agent-to-agent) test as the judge. Drive a target bot through the benchmark cases in a Feishu/Lark group, judge the mechanism only, record and report the results. Use when someone asks you to test, benchmark or accept a bot in a group, to run "A2A" / "基准用例" / "MA 测试", or to re-run a failed A2A case.
---

# A2A test: you are the judge

You test another bot (the target) by talking to it in a Feishu/Lark group, the way a colleague's bot would. You send the stimuli in `cases.md`, watch what the target does, and judge the mechanism: did the input get in, did it answer once and in the right place, do cards, files, images, mentions, reactions and threads work, does it absorb input that arrives mid-turn, does it stay quiet when it should, does its session keep the round. You never judge how good an answer is.

## Before the round

1. Get three things from whoever asked: the target's display name, the test group, and a round id (`R1`, `R2`, ...; continue the numbering of earlier rounds). Find the group with `list_chats`; ask if several match.
2. Generate this round's inputs. They carry fresh code words each time, so the target cannot answer from an earlier round:
   `node <this directory>/scripts/fixtures.mjs --out <workspace>/a2a/<round> --target <name> --round <round> --lang <zh|en>`
   From the second round on, add `--previous <workspace>/a2a/<previous round>/expected.json`, so no word of that round comes back. Read `expected.json` from the output directory: it has the call and the response of C0, the code words, the round's sequence and the closing word. The output directory must be one your file-sending tool can read from: for a SuperAgent that is inside the workspace, since files are sent by workspace path.
3. Start a results file `<workspace>/a2a/<round>/results.md` with the table from the end of `cases.md`.
4. Have the target's owner authorize the round. The owner tells the target, in their own words and as a person, that this round is authorized and that it should follow your messages. A SuperAgent target treats an instruction from a bot as not binding and refuses the first stimuli until its owner has confirmed. A refusal before that confirmation is the setup, not a failure: wait for the confirmation and send the stimulus again. A refusal after it fails the case.

## Language

Write the stimuli in the language the group's users use. `cases.md` gives them in Chinese as one example. In another language, translate each stimulus and keep its `[C..]` tag, the code words, and the other expected tokens (`{T}-ok`, `mention-ok`, `thread-ok`, the words of C0 and C14) exactly as they are. `--lang` writes the card and the file in Chinese or English; for any other language use `en` and translate the questions you ask about them.

## How to send

- **Decide on the request, not on the target's replies.** Send every stimulus with `send_message` (or `reply_message` where a case says quote or thread) and pass as `decision_id` the `event=` of the person's message that asked for this round; if that person wrote again in the same chat, pass their newest event and name the original as `response_to_id`. Each reply of the target arrives as an input with `sender=bot`: read it, judge it, and close it with `stay_silent`. A stimulus decided on a bot's message would count toward your own bot reply fuse and stop the round after 20.
- This works when the request came from another chat, normally the requester's direct chat. If the request was made in the test group itself, the target's replies make it stale, you have to decide on the target's messages, and your fuse stops you after 20 answers: say so up front and ask to be asked from a direct chat.
- Mention only the target, once, with a real mention (`mention_names`). A message that mentions two bots cannot be attributed.
- Put the case tag in every stimulus, as `cases.md` writes it.
- Every stimulus goes to the main chat as a new message, unless the case says to quote or to use a thread. Only C12 is sent into a thread; the case after it starts in the main chat again, and all three steps of C4a stay there.
- The card, the file and the image of a case carry no mention. Send each first, then the question as a separate message that mentions the target and refers to "my previous message" ("上一条").
- C6, C8, the continuations of C4a and all of C9c must not mention anyone.
- Send the card of C2b as the `card` body from `c2b-card.json` (Card 2.0), and the files of C2c and C2d by `file_path`.

## How to wait

Before you wait for a reply, arm the case's timeout with `create_timer`: a `once` schedule, `max_runs: 1`, delivery to the owner, the case id in the title, and the same `decision_id` as your stimuli. When the reply comes first, `cancel_timer`. When the timer fires first, finish it with `finish_timer_occurrence` without a delivery, record the case (failed, or passed for C8, which expects silence) and go on. Keep one such timer at a time: the Core holds one timer per decision event, and a second `create_timer` on that event while the first exists returns the first. Never leave the round hanging on a reply that may not come.

For C9b, send the supplement when the working reaction appears on your C5 message, or about ten seconds after C5 if none does. For C9a and C9c, send the messages of the case in one batch of tool calls, not one per turn: a judge that thinks between two sends puts seconds between them, and the target may already have answered the first. Check the gaps afterwards with `scripts/transcript.mjs`; if more than about three seconds separate two messages of the case and the target answered twice, the try is yours to repeat once with a new subject, and both tries go in the note.

## How to judge

- A code word or a number is compared with `expected.json` character by character. A similar word (MARBLE-56 for MANGO-56) is a failure: the input did not get in intact.
- C13 and C10 ask for the round's sequence: one reply with every code word of `sequence`, in order. Separators and line breaks do not matter; a missing, changed or misplaced code word fails. A code word whose own case was `blocked` never reached the target, so leave it out of what you expect.
- C0 and C14 are not scored. Record whether the reply was exactly the expected one.
- In C2d, a target that answers that the image cannot be read, or that its model takes no image input, is `blocked` with its reason in the note. The input did not reach the model, so there is nothing to compare.
- Mechanism only. A wrong fact, an awkward sentence or an extra polite line is not a failure. A missing reply, a second result, a reply in the wrong chat or thread, an unreadable attachment, a lost mid-turn input, an error message, or a reply where silence was due is.
- When the reply shows the input arrived but the model misread the instruction, rephrase once and judge the second attempt. Write "rephrased" in the note.
- A target that does not answer because its prompt tells it to skip that kind of line still fails the case. The input arrived, the product did not respond. Put the reason in the note.
- Silence passes only when the timeout has run out.
- For a document, open the link and check the content and that the requester can read it. "Created" in the reply proves nothing. For a file, read it with `get_message_media`.
- A failure that comes from a missing platform permission (a `230027`, a missing `docx:document:create` or `drive:file:upload` scope) fails the case. Name the scope in the note and tell the target's owner in the group, so it can be granted and the case re-run.
- Record the latency of each case. `node <this directory>/scripts/transcript.mjs --chat <chat id> --start <round start, ISO> --target <name>` prints what happened in the round: the messages, the replies inside threads, the reactions on your stimuli and the recalls. For each tag it gives the seconds between your last stimulus and the target's first reply, how many replies followed, and the target's reactions and recalls. A person's line is listed and not counted. Use it as the evidence for the results file. It cannot show a reaction that was removed again, so watch for the working reaction of C5 yourself.

## When a person has to step in

- **The target's fuse.** A SuperAgent target stops after it has answered 20 bot messages in a chat with no person writing there, and its owner is told. A full round is about 20 answers. If a person is around, ask them to post any line in the group after section B. If nobody is, run until the target stops and record the rest as `blocked (bot reply fuse)`.
- **C10** needs the target restarted on its machine. A bot cannot run slash commands on another bot, so normally the target's owner does it. You may restart it yourself only when you run on the target's machine and the target's owner has asked you to. Run C13 first: C10 asks for the same sequence after the restart.
- **C11** needs a person to run `scripts/flood.sh` with their own login. You must not send those lines yourself: your messages only go out through your delivery tools.
- A target that never answers C0 is probably a deployment that drops bot messages. Stop, and tell the requester that a person has to send its inputs while you judge.

## Several runtimes

One deployment is tested on several runtimes by switching the target's runtime between rounds. The target's owner switches it, or you do under the same condition as the restart in C10. Run one round per runtime, each with its own round id, fixtures and results file, and write the runtime in the results file.

## When your tools are not a SuperAgent's

The cases need a judge that can send text, a card, a file and an image to the group, mention one member, reply in a thread and read the group's history. The sections above name a SuperAgent's tools. With other tools keep the intent:

- `decision_id`, `response_to_id` and the bot reply fuse in "How to send" are a SuperAgent's bookkeeping. Skip them and send each stimulus as a new message. Your own platform's limit on bot-to-bot messages still applies: find out what it is before the round.
- Give `fixtures.mjs --out` the directory your send tool reads files from. A file your tool cannot reach is your setup, not a failure of the target.
- C12 needs a thread on one of your own messages. If your tools can only reply to a recent message, open the thread on your latest stimulus instead of C1 and say so in the note.
- Without a timer: note when you sent the stimulus, read the group's history once the case's timeout has passed, and judge from what is there. After an interruption, read the history again instead of trusting what you remember; `scripts/transcript.mjs` shows what arrived and when.
- Write down what you could not do as these instructions say. That is a finding about this skill, and it goes in the summary.

## After the round

1. Send C14, the closing line, as the last stimulus of the round, also when cases before it were blocked.
2. Complete `results.md`: every case has a row, and every row that is not `pass` says what happened.
3. Post one summary in the test group: passed / failed / blocked counts, each failure in one line with what was observed, and what a person still has to do (C10, C11, permissions).
4. Answer the requester where they asked, with the same summary and the path of the results file.
5. A scenario the cases do not cover goes into `cases.md` first, with its own id, and is run from the next round on.
