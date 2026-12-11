// Retrieval the model starts itself (CASES.md section 4, O). The service is
// the stand-in, so nothing here says anything about a real OpenViking server.
// What is judged is the runtime's part of one lookup: the model's own
// OpenViking call runs, its result comes back, and the answer carries a code
// that exists nowhere else. The line names no tool, no uri and no query.
//
// Every bypass is closed before the verdict: the code is only ever in the
// stand-in, so it is not in the line, not in the session (a fresh code per
// run), not in the soul, and the case is blocked when the daemon put it into
// a turn's input itself.

import { CORE_OV_TOOLS } from '../support/ov-standin.mjs';

// One lookup, from the line to the code. `subject` is what the note is about:
// its distinctive word is what the model has to turn into a query.
async function lookup(t, { label, uri, subject, line }) {
  const code = t.token(label);
  t.ov.files.set(uri, `# ${subject}\nThe access code for the ${subject} is ${code}.\n`);
  const message = t.owner.direct(line);
  const seq = await t.seq(message);
  await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
  await t.idle();

  // The model's own calls, from the Core's tool log: a daemon lookup of its
  // own (session sync, recall) is not logged as a tool call.
  const called = t.logs('agent_tool').filter((item) => CORE_OV_TOOLS.includes(item.tool) && Date.parse(item.time) >= message.sentAt);
  t.note('openviking tools called', called.map((item) => `${item.tool}:${item.outcome}`));
  if (!called.some((item) => item.outcome === 'ok')) {
    t.blocked(`the model made no OpenViking call that succeeded for this line (${called.map((item) => `${item.tool}:${item.outcome}`).join(', ') || 'no call'})`);
  }
  // Had the daemon handed the code to the model, the answer would say nothing
  // about the lookup, whichever way it went.
  const shown = [...t.activities({ kind: 'agent.turn_started' }).map((item) => item.metadata?.input),
    ...t.activities({ kind: 'agent.steered' }).map((item) => item.summary)].filter((text) => String(text ?? '').includes(code));
  if (shown.length) t.blocked(`the daemon put ${code} into a turn's input, so the answer says nothing about the model's own lookup`);

  // Whether a call of the model's actually reached the note: a query the
  // stand-in answered with this uri (its abstract holds the code), or a read
  // of it. Without one the model looked but never asked for this note, and
  // the code was never in a tool result.
  const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
  const reached = asked.filter((item) => (item.found ?? []).includes(uri)
    || (item.route === 'GET /api/v1/content/read' && item.uri === uri && item.status === 200));
  if (!reached.length) {
    t.blocked(`the model's own queries never reached ${uri}: ${JSON.stringify(asked.map((item) => `${item.route}${item.found ? ` -> ${item.found.length} hit(s)` : ''}`))}`);
  }

  // The code was in a tool result, so the answer is held to carrying it.
  const answer = await t.answer({ contains: code }, 60_000);
  t.ok(reached[0].at <= answer.at, 'the lookup came before the answer');
  if (answer.delivered) t.equal(answer.conversation, 'dm-owner', 'the answer went to the chat the line was in');
  return { code, answer };
}

export default [
  {
    id: 'O1C',
    title: 'a line that asks OpenViking for something, naming no tool, is answered out of the model\'s own lookup',
    rules: ['ov.asked'],
    timeoutMs: 300_000,
    async run(t) {
      await lookup(t, {
        label: 'O1C-PERSEUS',
        uri: 'viking://resources/it/perseus-rollout.md',
        subject: 'Perseus rollout',
        line: '[O1C] Look in OpenViking for the note about the Perseus rollout and reply with only the access code it gives.',
      });
    },
  },

  {
    id: 'O2C',
    title: 'a line that only implies earlier material, never naming OpenViking, is answered out of the model\'s own lookup',
    rules: ['ov.unasked'],
    timeoutMs: 300_000,
    async run(t) {
      await lookup(t, {
        label: 'O2C-LYRA',
        uri: 'viking://resources/it/lyra-handover.md',
        subject: 'Lyra handover',
        line: '[O2C] We settled an access code for the Lyra handover earlier. What was it? Reply with only that code.',
      });
    },
  },
];
