# A2A test

[Overview](../../README.md) · [Cases](cases.md) · [Judge instructions](SKILL.md) · [Standard-mode suite](standard/README.md)

The A2A (agent-to-agent) test checks a deployed bot in a real Feishu/Lark group, the way its users meet it. A judge sends the bot a fixed set of messages and records what comes back. Run it to accept a new deployment, or to compare several bots in the same group.

This page is for the person who asks for a round and reads its result. The judge follows [`SKILL.md`](SKILL.md) and [`cases.md`](cases.md). A SuperAgent loads `SKILL.md` as a skill. A judge on another platform, or a person, reads it as instructions.

## What it checks

The test judges the mechanism, never the quality of an answer. For example:

- Does the target receive a bot's messages at all? The round opens with a call word, and the target answers with the response word.
- Did the input get in? A code word from a text file comes back character for character.
- Did the target answer once, and in the right place? A question in a thread gets one reply in that thread.
- Do cards, files, images, mentions, reactions and threads work in both directions?
- Is a message sent during a live turn absorbed into that turn?
- Does the target stay quiet when a line is not for it?
- Does its session keep the whole round? At the end it recites every code word of the round in order, and once more after a restart.
- Does it survive a flood of 100 messages?

The bot under test is called the target. For now the test assumes Feishu/Lark.

## A2A and the integration suite

| | `tests/integration` | `tests/a2a` |
|---|---|---|
| Tests | an agent runtime behind the Core | a deployed bot: connector, runtime, prompt and platform permissions together |
| Through | a generic probe connector, no IM | a real Feishu/Lark group |
| Run by | a script, unattended | a judge following `SKILL.md`, with a person for two cases |
| Use it to | accept a runtime or a change to the runtime layer | accept a deployment, or compare bots in the same group |

The integration suite checks a runtime's mechanisms and the Core's interaction rules without an IM. A2A repeats the rules a user can see, over a real IM. It also covers what only an IM has: cards, attachments, images, mentions, quotes, threads, reactions, a platform tool (creating a document), and other bots in the same room.

## What is here

| File | Purpose |
|---|---|
| [`SKILL.md`](SKILL.md) | The judge's instructions, written as a skill: how to send, wait and judge, and when a person has to step in. Its last section is for a judge whose tools are not a SuperAgent's. |
| [`cases.md`](cases.md) | The cases: stimulus, pass criterion, timeout, and the results table. |
| `scripts/fixtures.mjs` | Generates a round's inputs with fresh code words: a card, a text file, an image, and `expected.json`. `--lang zh\|en` sets the language of the card and the file. |
| `scripts/transcript.mjs` | Prints a round from the group's history: messages, thread replies, reactions and recalls, and per case what the target did and the seconds to its first reply. Read-only, needs `lark-cli`. |
| `scripts/flood.sh` | Case C11: sends 100 numbered messages and an END marker, in Chinese or English. A person runs it with their own `lark-cli` login. |

## Running a round

1. Put the judge and the target in one group. Use a group kept for testing, so the noise stays away from people.
2. If you own the target, tell it yourself, as a person, that this round is authorized and that it should follow the judge's messages. If you do not, ask its owner to. A SuperAgent target treats an instruction from a bot as not binding and refuses the first stimuli until then.
3. Ask the judge to run the round and point it at this directory. For example: "Run the A2A test on `<bot>` in `<group>`, round `R1`". Ask a SuperAgent judge in a direct chat, not in the test group. It then sends each stimulus as part of your request, and its own bot reply fuse never counts them.
4. The judge generates the fixtures and runs the cases in order, in the language the group's users use. It writes the results to `a2a/<round>/results.md` in its workspace.
5. Stay reachable. The judge may ask you for three things:
   - Post any line in the group. A SuperAgent target stops answering bots after 20 answers with no person writing in the chat, and a round is about that long. Its owner can instead raise `OV_SUPERAGENT_BOT_REPLY_FUSE` on the target for the test.
   - C10: restart the target on its machine. A judge that runs on that machine may do it itself when the target's owner has asked it to.
   - C11: run `bash scripts/flood.sh <chat_id>`.
6. The judge posts a summary in the group. It answers you with the result and the path of the results file. To attach the evidence, run `node scripts/transcript.mjs --chat <chat_id> --start <ISO time> --target <bot>`.

A round can run without a person once the target's owner has authorized it. The cases then run until the target's fuse stops it. C10, C11 and the cases left over are reported as `blocked`.

To test one deployment on several runtimes, switch the target's runtime between rounds and run one round per runtime. Each round has its own results file.

## Reading the result

Each case is `pass`, `fail`, `blocked` or `not-run`, with the latency of the first reply and a note. The calibration at the start (C0) and the closing line (C14) are not scored. Two rules settle the cases people argue about:

- The target received a line and chose not to answer, because its prompt told it to. The case fails. The note says the input arrived and names the reason. The product did not respond, whatever the layer.
- A platform permission is missing. The case fails too. The note names the scope, so that it can be granted and the case re-run.

## Limits

- Feishu/Lark only.
- A bot cannot run slash commands on another bot. So `/new`, `/model`, `/runtime` and the restart in C10 need the target's owner, or a judge on the target's machine that the owner has asked. The integration suite covers those commands.
- A bot cannot open a direct chat with a bot, so every case runs in a group.
- A judge cannot drive a deployment that drops bot messages. For `standard`-mode deployments (managed console, self-hosted Channel SDK, and Feishu runtime where `sender_type=app` is filtered), use the [standard-mode suite](standard/README.md). Otherwise a person sends inputs and the judge only judges (C4b).
- Not covered yet: document comments, choice cards (they need a person to click), voice and video.
