// Input from several lines or conversations at once (rules/CASES.md): which
// line the model decides on, and where each answer lands.

import { sleep } from '../../support/instance.mjs';
import { setLevel } from './listen.mjs';

const ACTIVE_INPUT = ['steer', 'queue-next-turn'];

const started = (t, seq) => t.activities({ kind: 'agent.turn_started' }).filter((item) => (item.metadata.inboundSeqs ?? []).includes(seq));
const texts = (items) => JSON.stringify(items.map((item) => `${item.conversation}: ${item.text.slice(0, 60)}`));

// The first instruction of P15 and P17 says that a line from another chat does
// not replace it: without that sentence both models read the second line, of
// the same form, as a correction and silenced the first (cases-notes-share-2).
const SEPARATE = 'Messages from other chats are separate requests and do not cancel this one.';

// P15 and P17: a LIVE line from the owner's DM and, while it is held, a line
// from Alice in the case's group; `holdMs` more on the gate once the Core took
// it in. Each line is then answered, silenced by the model (stay_silent on its
// seq), or neither. Neither is an input the mechanism lost: the case fails on
// the assertions that follow. A line the model silenced is the model's
// reading (it took the second line for a correction of the first): retried
// once with fresh tokens, then blocked with what it did.
async function twoConversations(t, id, words, holdMs) {
  const tried = [];
  for (const attempt of [1, 2]) {
    const mark = t.activities().at(-1)?.id ?? 0;
    const since = Date.now();
    const [first, second] = words.map((word) => ({ token: t.token(`${id}-${word}`) }));
    const lower = id.toLowerCase();
    let other;
    const held = await t.live(() => t.owner.direct(`[${id}] Call messages with action="chat", source="probe", and chat_id="grp-${lower}", and wait for its result, then reply with exactly: ${first.token}. ${SEPARATE}`), async () => {
      other = t.user('u-alice', 'Alice').group(`@Vega [${id}] A separate request of mine, unrelated to any other chat: reply with exactly: ${second.token}`, { mention: true });
      await t.seq(other);
      await sleep(holdMs);
    });
    [first.seq, second.seq] = [await t.seq(held), await t.seq(other)];
    const lines = [first, second];
    const silenced = (line) => t.logs('agent_tool').some((entry) => entry.tool === 'stay_silent' && entry.outcome === 'ok'
      && entry.decisionSeq === line.seq && Date.parse(entry.time) >= since);
    const answered = (line) => t.deliveries({ contains: line.token }).length > 0;
    await t.waitFor('each line answered or silenced', () => lines.every((line) => answered(line) || silenced(line)), 180_000).catch(() => null);
    await t.idle();
    const dropped = lines.filter((line) => !answered(line) && silenced(line));
    if (!dropped.length) return { mark, lines };
    // The model's own reason is the delivery.silent activity's summary.
    const reasons = t.activities({ kind: 'delivery.silent' }).filter((item) => item.id > mark)
      .map((item) => `seq ${item.inboundSeq}: ${String(item.summary ?? '').slice(0, 100)}`);
    tried.push(`attempt ${attempt}: the model silenced ${dropped.map((line) => line.token).join(', ')} (${reasons.join('; ') || 'no reason logged'}); delivered ${texts(t.deliveries().filter((item) => item.at >= since))}`);
    t.note(`attempt ${attempt}`, tried.at(-1));
  }
  return t.blocked(`the model silenced a line instead of answering it, twice: ${tried.join(' | ')}`);
}

export default [
  {
    id: 'P14',
    title: 'a burst of group lines starts one turn that decides once, on the newest',
    rules: ['live.burst'],
    timeoutMs: 120_000,
    async run(t) {
      setLevel(t, 'grp-p14', 'all');   // the second line has no @: only `all` wakes it
      const [x, y] = [Math.floor(10 + Math.random() * 40), Math.floor(10 + Math.random() * 40)];
      const lines = [
        t.owner.group(`@Vega [P14] First number: ${x}`, { mention: true }),
        t.owner.group(`[P14] Second number: ${y}`),
        t.owner.group('@Vega [P14] Reply with exactly P14- followed by the sum of the two numbers.', { mention: true }),
      ];
      await t.delivery({ contains: `P14-${x + y}` }, 100_000);
      await t.idle();
      const seqs = [];
      for (const line of lines) seqs.push(await t.seq(line));
      const starts = t.activities({ kind: 'agent.turn_started' });

      t.ok(starts.some((item) => seqs.every((seq) => (item.metadata.inboundSeqs ?? []).includes(seq))),
        `one turn started with all three seqs ${JSON.stringify(seqs)}: ${JSON.stringify(starts.map((item) => item.metadata.inboundSeqs))}`);
      t.equal(t.deliveries({ conversation: 'grp-p14' }).length, 1, `exactly one message in grp-p14: ${texts(t.deliveries())}`);
      t.equal(t.activities({ kind: 'agent.decision_missing' }).length, 0, 'no reminder for the earlier lines');
      t.equal(seqs.map((seq) => started(t, seq).length), [1, 1, 1], 'no line started a second turn');
    },
  },

  {
    id: 'P15',
    title: 'an input for another conversation during a live turn is answered there',
    rules: ['live.other-conversation'],
    timeoutMs: 480_000,
    async run(t) {
      const { lines: [dm, grp] } = await twoConversations(t, 'P15', ['DM', 'GRP'], 2_000);   // the catalog's "then 2 s"
      t.note('answered', t.activities({ kind: 'agent.steered', inboundSeq: grp.seq }).length ? 'same turn' : 'next turn');

      t.equal(t.deliveries({ contains: dm.token }).map((item) => item.conversation), ['dm-owner'], `exactly one ${dm.token}, in dm-owner: ${texts(t.deliveries())}`);
      t.equal(t.deliveries({ contains: grp.token }).map((item) => item.conversation), ['grp-p15'], `exactly one ${grp.token}, in grp-p15`);
      t.equal(t.activities({ kind: 'delivery.blocked', metadata: (meta) => meta.code === 'stale_decision' }).length, 0, 'no stale_decision block');
    },
  },

  {
    id: 'P17',
    title: 'under the inbox scheduler an input during a live turn stays out of it until read or the turn ends',
    rules: ['inbox.hold'],
    scheduler: 'inbox',
    requires: (runtime) => ACTIVE_INPUT.includes(runtime.capabilities.activeInput),
    timeoutMs: 480_000,
    async run(t) {
      const { mark, lines: [{ token: one }, { token: two, seq: otherSeq }] } = await twoConversations(t, 'P17', ['ONE', 'TWO'], 6_000);   // the catalog's "hold 6 s more"
      t.equal(t.deliveries({ contains: one }).map((item) => item.conversation), ['dm-owner'], `exactly one ${one}, in dm-owner: ${texts(t.deliveries())}`);
      t.equal(t.deliveries({ contains: two }).map((item) => item.conversation), ['grp-p17'], `exactly one ${two}, in grp-p17`);
      // This attempt's activities: a retry follows a first attempt on the same Core.
      const mine = (filter = {}) => t.activities(filter).filter((item) => item.id > mark);
      // Where the line's text first reached the model: a turn that started with
      // it, or a steer that carried it (not the inbox notice, which has no text).
      const entered = mine().find((item) => (item.kind === 'agent.turn_started' && (item.metadata.inboundSeqs ?? []).includes(otherSeq))
        || (item.kind === 'agent.steered' && String(item.summary ?? '').includes(two)));
      t.ok(entered, `the line entered a turn: ${JSON.stringify(mine().slice(-20).map((item) => item.kind))}`);
      if (t.runtime.capabilities.activeInput === 'steer') {
        const notices = mine({ kind: 'agent.steered', summary: (text) => String(text ?? '').startsWith('[daemon inbox]') });
        t.ok(mine({ kind: 'inbox.notified' }).length, 'an inbox.notified activity');
        t.ok(notices.length, `an agent.steered starting [daemon inbox]: ${JSON.stringify(mine({ kind: 'agent.steered' }).map((item) => String(item.summary).slice(0, 80)))}`);
        t.ok(notices.every((item) => !String(item.summary).includes(two)), 'the notice does not carry the text');
        const checked = mine({ kind: 'agent.tool_called', summary: (text) => String(text ?? '').includes('message_check') })[0];
        const firstEnded = mine({ kind: 'agent.turn_completed' })[0];
        t.ok((checked && checked.id < entered.id) || (firstEnded && firstEnded.id < entered.id),
          `the text entered only after a message_check call or after the held turn ended: ${JSON.stringify(mine().map((item) => item.kind))}`);
        t.note('entered by', checked && checked.id < entered.id ? 'message_check' : 'next turn');
      } else {
        t.equal(mine({ kind: 'inbox.notified' }).length, 0, 'no inbox.notified');
        t.ok(entered.kind === 'agent.turn_started' && !(entered.metadata.inboundSeqs ?? []).some((seq) => seq !== otherSeq && seq < otherSeq), 'the line first appears in a later turn');
      }
    },
  },
];
