// The listen gate (rules/CASES.md): which group lines wake the model, and
// where the ones that do not wake it show up again.

import fs from 'node:fs';
import path from 'node:path';

// Pins a group's level in the instance's listen.json. The Core reads the file
// again when the next line arrives, so the level holds from the case's first
// line on. Written whole and renamed into place: the Core never reads half a
// file. A product without the gate ignores the file.
export function setLevel(t, chat, level) {
  const file = path.join(t.instance.dirs.data, 'listen.json');
  const value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  value.chats = { ...value.chats, [chat]: level };
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

// The gate's verdict on a line, from its message.received activity.
const verdict = async (t, message) => {
  await t.seq(message);
  return t.activities({ kind: 'message.received', summary: message.text })[0].metadata ?? {};
};
const startedWith = (t, seq) => t.activities({ kind: 'agent.turn_started' }).filter((item) => (item.metadata?.inboundSeqs ?? []).includes(seq));

// Send a line and wait until the turn that took it is over.
async function turnOn(t, message) {
  const seq = await t.seq(message);
  await t.waitFor(`the turn on seq ${seq} to end`, () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 150_000);
  await t.idle();
  return seq;
}

export default [
  {
    id: 'P18',
    title: 'at mention, a line with no signal wakes nothing, and the next woken line carries it as context',
    rules: ['listen.held', 'listen.catch-up'],
    timeoutMs: 240_000,
    async run(t) {
      setLevel(t, 'grp-p18', 'mention');
      const word = t.token('ORCHID');
      const alice = t.user('u-alice', 'Alice');
      const held = alice.group(`[P18] The code word for today is ${word}.`);
      const heldVerdict = await verdict(t, held);
      const heldSeq = await t.seq(held);
      t.equal([heldVerdict.listen, heldVerdict.level], ['held', 'mention'], `the line is held at mention: ${JSON.stringify(heldVerdict)}`);

      const asked = await turnOn(t, alice.group('@Vega [P18] Which code word did I give just before this? Reply with it alone.', { mention: true }));
      const started = startedWith(t, asked);
      t.equal(started.length, 1, 'one turn took the woken line');
      const lines = String(started[0].metadata.input ?? '').split('\n');
      const header = lines.findIndex((line) => line.startsWith('[daemon context'));
      t.ok(header >= 0 && lines.slice(header + 1).some((line) => line.includes(word) && !line.includes('event=')),
        `the held line is in the woken line's [daemon context] block: ${lines.join('\n').slice(0, 600)}`);
      t.ok(!lines.some((line) => line.includes(`event=${held.eventId}`)), 'the held line is never an input of its own');
      t.equal(startedWith(t, heldSeq).length, 0, 'no turn took the held line');
      t.equal(t.activities({ inboundSeq: heldSeq }).filter((item) => ['delivery.silent', 'delivery.sent', 'agent.decision_missing'].includes(item.kind)).map((item) => item.kind),
        [], 'the held line got no decision and no reminder');
    },
  },

  {
    id: 'P19',
    title: 'at mention, a person the agent just answered wakes it without an @, and another person does not',
    rules: ['listen.sticky'],
    timeoutMs: 360_000,
    async run(t) {
      setLevel(t, 'grp-p19', 'mention');
      const [one, two] = [t.token('P19-ONE'), t.token('P19-TWO')];
      const alice = t.user('u-alice', 'Alice');
      await turnOn(t, alice.group(`@Vega [P19] Reply with exactly: ${one}`, { mention: true }));
      // Stickiness follows an answer the agent sent: without one there is nothing to judge.
      if (!t.deliveries({ contains: one }).length) return t.blocked(`the model did not answer the first line (sent: ${JSON.stringify(t.deliveries().map((item) => item.text))})`);

      const bob = await verdict(t, t.user('u-bob', 'Bob').group('[P19] Lunch is at noon today.'));
      t.equal(bob.listen, 'held', `a line from someone the agent did not answer is held: ${JSON.stringify(bob)}`);

      const followUp = alice.group(`[P19] One more: reply with exactly ${two}`);
      const sticky = await verdict(t, followUp);
      t.ok(sticky.listen === 'pending' && (sticky.reasons ?? []).includes('sticky_person'),
        `Alice's line without an @ waits to wake on sticky_person: ${JSON.stringify(sticky)}`);
      await turnOn(t, followUp);
      t.equal(startedWith(t, await t.seq(followUp)).length, 1, 'one turn took Alice\'s line');
    },
  },
];
