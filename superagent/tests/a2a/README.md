# A2A test

[Overview](../../README.md) · [Cases](cases.md) · [Judge instructions](SKILL.md)

The A2A (agent-to-agent) test checks a deployed bot the way its users meet it: in a real group, through a real IM. One SuperAgent acts as the judge. It talks to the bot under test, the target, sends it a fixed set of stimuli and judges what comes back. For now the test assumes Feishu/Lark.

It judges the mechanism, never the quality of an answer: whether an input got in, whether the target answered once and in the right place, whether cards, files, images, mentions, reactions and threads work in both directions, whether input that arrives during a live turn is absorbed, whether the target stays quiet when a line is not for it, whether it survives a restart and a flood.

## A2A and the integration suite

| | `tests/integration` | `tests/a2a` |
|---|---|---|
| Tests | an agent runtime behind the Core | a deployed bot: connector, runtime, prompt and platform permissions together |
| Through | a generic probe connector, no IM | a real Feishu/Lark group |
| Run by | a script, unattended | a judge agent following `SKILL.md`, with a person for two cases |
| Use it to | accept a runtime or a change to the runtime layer | accept a deployment, or compare bots in the same group |

The integration suite is the gate for the product's interaction rules. A2A repeats the user-visible ones over a real IM and adds what only an IM has: cards, attachments, images, mentions, quotes, threads, reactions, a platform tool (creating a document), and other bots in the same room.

## What is here

| File | Purpose |
|---|---|
| [`SKILL.md`](SKILL.md) | The judge's instructions. Any SuperAgent can load it and run a round; its last section is for a judge with other tools. |
| [`cases.md`](cases.md) | The cases: stimulus, pass criterion, timeout, and the results table. |
| `scripts/fixtures.mjs` | Generates a round's inputs with fresh codes: a card, a text file, an image, and `expected.json`. |
| `scripts/transcript.mjs` | Prints a round from the group's history: every message, and per case the number of replies and the seconds to the first one. Read-only, needs `lark-cli`. |
| `scripts/flood.sh` | Case C11: sends 100 numbered messages and an END marker. A person runs it with their own `lark-cli` login. |

## Running a round

1. Put the judge and the target in one group. A group used only for testing keeps the noise away from people.
2. Ask the judge in a direct chat, not in the test group: "Run the A2A test on `<bot>` in `<group>`, round `R1`", and point it at this directory. Asking from a direct chat matters: the judge then sends each stimulus as part of your request, and its own bot reply fuse never counts them.
3. The judge generates the fixtures, runs the cases in order, and writes `a2a/<round>/results.md` in its workspace.
4. Stay reachable for three things:
   - Post any line in the group when the judge asks. A SuperAgent target stops answering bots after 20 answers with no person writing in the chat, and a round is about that long. Its owner can instead raise `OV_SUPERAGENT_BOT_REPLY_FUSE` on the target for the test.
   - C10: restart the target on its machine when the judge asks.
   - C11: run `bash scripts/flood.sh <chat_id>` when the judge asks.
5. The judge posts a summary in the group and answers you with the result and the path of the results file. To attach the evidence: `node scripts/transcript.mjs --chat <chat_id> --start <ISO time>`.

A round without a person still runs sections A to E until the target's fuse stops it; C10, C11 and whatever is left are reported as `blocked`.

## Reading the result

Each case is `pass`, `fail`, `blocked` or `not-run`, with the latency of the first reply and a note. Two rules decide the cases people argue about:

- A target that received a line and chose not to answer because its prompt told it to fails the case. The note says the input arrived and names the reason. The product did not respond, whatever the layer.
- A missing platform permission fails the case too. The note names the scope, so that it can be granted and the case re-run.

## Limits

- Feishu/Lark only. The stimuli are in Chinese.
- A bot cannot run slash commands on another bot, so `/new`, `/model`, `/runtime` and the restart in C10 need the target's owner. The integration suite covers those commands.
- A bot cannot open a direct chat with a bot, so every case runs in a group.
- A deployment that drops bot messages cannot be driven by a judge. A person sends its inputs and the judge only judges (C4b).
- Not covered yet: document comments, choice cards (they need a person to click), voice and video.
