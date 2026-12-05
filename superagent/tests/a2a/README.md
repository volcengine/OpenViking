# A2A test

[Overview](../../README.md) · [Cases](cases.md) · [Judge instructions](SKILL.md)

The A2A (agent-to-agent) test checks a deployed bot in a real Feishu/Lark group, the way its users meet it. A judge sends the bot a fixed set of messages and records what comes back. Run it to accept a new deployment, or to compare several bots in the same group.

This page is for the person who asks for a round and reads its result. The judge follows [`SKILL.md`](SKILL.md) and [`cases.md`](cases.md). A SuperAgent loads `SKILL.md` as a skill. A judge on another platform, or a person, reads it as instructions.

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
| Run by | a script, unattended | a judge following `SKILL.md`, with a person for two cases |
| Use it to | accept a runtime or a change to the runtime layer | accept a deployment, or compare bots in the same group |

The integration suite checks a runtime's mechanisms and the Core's interaction rules without an IM. A2A repeats the rules a user can see, over a real IM. It also covers what only an IM has: cards, attachments, images, mentions, quotes, threads, reactions, a platform tool (creating a document), and other bots in the same room.

## What is here

| File | Purpose |
|---|---|
| [`SKILL.md`](SKILL.md) | The judge's instructions, written as a skill: how to send, wait and judge, and when a person has to step in. Its last section is for a judge whose tools are not a SuperAgent's. |
| [`cases.md`](cases.md) | The cases: stimulus, pass criterion, timeout, and the results table. |
| `scripts/fixtures.mjs` | Generates a round's inputs with fresh codes: a card, a text file, an image, and `expected.json`. |
| `scripts/transcript.mjs` | Prints a round from the group's history: every message, and per case the number of replies and the seconds to the first one. Read-only, needs `lark-cli`. |
| `scripts/flood.sh` | Case C11: sends 100 numbered messages and an END marker. A person runs it with their own `lark-cli` login. |

## Running a round

1. Put the judge and the target in one group. Use a group kept for testing, so the noise stays away from people.
2. Ask the judge to run the round and point it at this directory. For example: "Run the A2A test on `<bot>` in `<group>`, round `R1`". Ask a SuperAgent judge in a direct chat, not in the test group. It then sends each stimulus as part of your request, and its own bot reply fuse never counts them.
3. The judge generates the fixtures and runs the cases in order. It writes the results to `a2a/<round>/results.md` in its workspace.
4. Stay reachable. The judge may ask you for three things:
   - Post any line in the group. A SuperAgent target stops answering bots after 20 answers with no person writing in the chat, and a round is about that long. Its owner can instead raise `OV_SUPERAGENT_BOT_REPLY_FUSE` on the target for the test.
   - C10: restart the target on its machine.
   - C11: run `bash scripts/flood.sh <chat_id>`.
5. The judge posts a summary in the group. It answers you with the result and the path of the results file. To attach the evidence, run `node scripts/transcript.mjs --chat <chat_id> --start <ISO time>`.

A round can run without a person. Sections A to E then run until the target's fuse stops it. C10, C11 and the cases left over are reported as `blocked`.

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
