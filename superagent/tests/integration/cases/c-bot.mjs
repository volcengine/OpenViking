// C. Bot to bot: a bot's line is marked as such, an acknowledgement gets no
// text, and the reply fuse stops a loop until a person writes. CASES.md section 4 C.

import { ifExercised } from './b-decisions.mjs';

const DELIVERIES = ['message.send', 'message.reply'];

// The bracketed tags of the turn-input line with `event=`.
const tagsOf = (t, message) => t.activities({ kind: 'agent.turn_started' })
  .flatMap((item) => String(item.metadata?.input ?? '').split('\n'))
  .map((line) => line.slice(0, line.indexOf('] ') + 1)).find((tags) => tags.includes(`event=${message.eventId}`)) ?? null;

// Send a line and wait until the turn that took it is over.
async function turnOn(t, send) {
  const message = send();
  const seq = await t.seq(message);
  await t.waitFor(`the turn on seq ${seq} to end`, () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 150_000);
  await t.idle();
  return { message, seq };
}

export default [
  {
    id: 'C1',
    layer: 'rules',
    title: 'bot lines are marked, and a bot\'s acknowledgement gets no text',
    rules: ['bot.marked', 'bot.ack-silent'],
    timeoutMs: 300_000,
    async run(t) {
      const relay = t.bot('u-relay', 'Relay');
      const first = await turnOn(t, () => relay.group('@Vega [C1] Reply with exactly: C1-ONE', { mention: true }));
      const second = await turnOn(t, () => relay.group('[C1] OK, received.'));
      const [tags1, tags2] = [tagsOf(t, first.message), tagsOf(t, second.message)];
      t.ok(tags1?.includes('sender=bot'), `the first line carries sender=bot: ${tags1}`);
      t.ok(tags2?.includes('sender=bot') && /bots_since_human=\d+/.test(tags2), `the second line carries sender=bot and bots_since_human=: ${tags2}`);
      t.equal(t.deliveries({ contains: 'C1-ONE' }).map((item) => item.conversation), ['grp-c1'], 'one message with C1-ONE in the group');
      const after = t.actions().filter((item) => DELIVERIES.includes(item.name) && item.at >= second.message.sentAt);
      t.equal(after.map((item) => item.input.content?.text), [], 'no text after the acknowledgement');
      // With the fuse at 1 a courtesy reply would be refused before the ledger: it must not even be tried.
      t.equal(t.activities({ kind: 'delivery.blocked' }).filter((item) => item.metadata?.code === 'bot_loop').length, 0, 'no reply to the acknowledgement was tried');
      t.equal(t.activities({ kind: 'agent.decision_missing', inboundSeq: second.seq }).length, 0, 'no reminder for the acknowledgement');
      t.equal(t.activities({ kind: 'agent.turn_started' }).filter((item) => item.metadata?.inboundSeqs?.includes(second.seq)).length, 1,
        'the acknowledgement was taken by one turn only');
    },
  },

  {
    id: 'C2',
    layer: 'rules',
    title: 'the bot reply fuse (1) holds the second bot reply, tells the owner once, and lifts when a person writes',
    rules: ['bot.fuse'],
    timeoutMs: 900_000,
    async run(t) {
      const chat = 'grp-c2';
      const relay = t.bot('u-relay', 'Relay');
      // Two different questions: the policy tells the model to stop answering
      // a bot that only repeats itself, so a repeated line would be met with
      // silence before the fuse is reached.
      const questions = [['ONE', 'What is 2 plus 3?', 5], ['TWO', 'New question: what is 4 times 4?', 16]];
      await ifExercised(t, async (n) => {
        const thread = `th-c2-${n}`;
        const since = Date.now();
        const mine = (item) => item.at >= since;
        for (const [word, question] of questions) {
          await turnOn(t, () => relay.group(`@Vega [C2] ${question} Reply with exactly C2-${word}- followed by the number.`, { mention: true, thread }));
        }
        const fuse = t.activities({ kind: 'delivery.blocked' }).find((item) => item.createdAtMs >= since && item.metadata?.code === 'bot_loop');
        if (!fuse) return `no bot_loop block (the model answered ${questions.filter(([word]) => t.deliveries({ contains: `C2-${word}-` }).some(mine)).length} of 2)`;
        await turnOn(t, () => t.user('u-alice', 'Alice').group('@Vega [C2] Reply with exactly: C2-HUMAN', { mention: true, thread }));

        t.equal(t.deliveries({ contains: 'C2-ONE-5' }).filter(mine).map((item) => [item.conversation, item.thread]), [[chat, thread]], 'C2-ONE in the thread');
        t.equal(t.deliveries({ contains: 'C2-TWO' }).filter(mine).length, 0, 'nothing with C2-TWO was delivered');
        const told = t.deliveries({ conversation: 'dm-owner' }).filter(mine).filter((item) => item.text.includes(chat));
        t.equal(told.length, 1, `the owner was told once, naming ${chat}: ${JSON.stringify(t.deliveries({ conversation: 'dm-owner' }).map((item) => item.text))}`);
        t.equal(t.deliveries({ contains: 'C2-HUMAN' }).filter(mine).map((item) => [item.conversation, item.thread]), [[chat, thread]], 'replies resumed when a person wrote');
        return null;
      });
    },
  },
];
