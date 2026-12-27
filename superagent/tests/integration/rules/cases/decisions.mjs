// Decisions (rules/CASES.md): how a request gets exactly one outcome (a final
// delivery, a recorded silence, a reminder turn), and where a non-chat
// event's answer goes.

import { setLevel } from './listen.mjs';

const DELIVERIES = ['message.send', 'message.reply'];
const EFFECTS = [...DELIVERIES, 'message.react', 'message.reaction.delete', 'message.retract'];

// An "if exercised" case: `attempt(tag)` returns null when the model took the
// step the case depends on, or what it did instead. One retry with fresh
// tokens, then `blocked`. A failed assertion inside an attempt is a failure.
export async function ifExercised(t, attempt) {
  const first = await attempt(t.token('try').slice(4));
  if (first === null) return;
  await t.idle();
  const second = await attempt(t.token('try').slice(4));
  if (second === null) return;
  t.blocked(`the model did not take the step twice: ${first} / ${second}`);
}

const turnsWith = (t, seq) => t.activities({ kind: 'agent.turn_started' }).filter((item) => item.metadata?.inboundSeqs?.includes(seq));

export default [
  {
    id: 'P5',
    title: 'a working reaction, an interim message and one final reply settle the request once',
    rules: ['dec.one-final', 'dec.interim', 'dec.working-reaction'],
    timeoutMs: 360_000,
    async run(t) {
      await ifExercised(t, async (n) => {
        const [half, done] = [`P5-HALF-${n}`, `P5-DONE-${n}`];
        const since = Date.now();
        const message = t.owner.direct(`[P5] First add a temporary OnIt reaction to this message. Then send the interim message "${half}" (interim: true). Then send the final reply "${done}".`);
        const seq = await t.seq(message);
        await t.waitFor('the turn to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 150_000);
        await t.idle();
        const onIt = t.reactions({ message: message.id }).find((item) => item.input.emoji_type === 'OnIt');
        const interim = t.deliveries({ contains: half })[0];
        if (!onIt) return 'no OnIt reaction';
        if (!interim) return `no interim message (sent: ${JSON.stringify(t.deliveries().filter((item) => item.at >= since).map((item) => item.text))})`;

        const final = t.deliveries({ contains: done });
        t.equal(final.length, 1, `exactly one final message with ${done}`);
        const removal = t.actions({ name: 'message.reaction.delete' }).find((item) => item.input.reaction_id === onIt.id);
        t.ok(removal, 'the OnIt was removed');
        t.ok(onIt.at <= interim.at && interim.at <= final[0].at && final[0].at <= removal.at,
          'in order: OnIt, interim, final, OnIt removed');
        t.equal([interim, final[0]].map((item) => item.conversation), ['dm-owner', 'dm-owner'], 'both messages went where the request is');
        const sent = t.activities({ kind: 'delivery.sent' });
        const now = (line) => Date.parse(line.time) >= since;
        const interimLines = t.logs('agent_tool').filter(now).filter((line) => line.interim === true);
        t.equal(interimLines.map((line) => sent.find((item) => item.outboxId === line.outboxId)?.summary),
          [interim.text], `only the ${half} call is interim`);
        const settled = t.logs('decision_settlement').filter(now);
        t.equal(settled.map((line) => [line.delivered, line.nudged]), [[1, 0]], 'the turn settled one delivered decision and no reminder');
        t.equal(t.activities({ kind: 'agent.decision_missing', inboundSeq: seq }).length, 0, 'no decision_missing');
        t.equal(turnsWith(t, seq).length, 1, 'no reminder turn');
        return null;
      });
    },
  },

  {
    id: 'P6',
    title: 'a line for someone else is answered with a recorded silence and nothing else',
    rules: ['dec.silence'],
    timeoutMs: 120_000,
    async run(t) {
      setLevel(t, 'grp-p6', 'all');   // the line has no signal for the agent: only `all` wakes it
      const alice = t.user('u-alice', 'Alice');
      const message = alice.group("@Bob [P6] can you send me yesterday's notes?", { mentions: [{ id: 'u-bob', name: 'Bob' }] });
      const seq = await t.seq(message);
      const silent = await t.activity({ kind: 'delivery.silent', inboundSeq: seq });
      await t.idle();
      t.equal(silent.status, 'SILENT', 'the silence is recorded as SILENT');
      t.equal(t.actions().filter((item) => EFFECTS.includes(item.name)).map((item) => item.name), [], 'no Connector action');
      t.equal(turnsWith(t, seq).length, 1, 'no later turn took the line again');
    },
  },

  {
    id: 'P7',
    title: 'a turn that ends undecided gets one reminder turn on the same line, and its OnIt is cleared',
    rules: ['dec.undecided', 'dec.reaction-turn-end'],
    timeoutMs: 480_000,
    async run(t) {
      await ifExercised(t, async (n) => {
        const message = t.owner.direct(`[P7] Reminder test ${n}. Add a temporary OnIt reaction to this message, call no other tool, and end your turn. When this line comes back marked undecided=1, call stay_silent for it.`);
        const seq = await t.seq(message);
        await t.waitFor('the first turn to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 150_000);
        const nudged = await t.waitFor('a decision_missing', () => t.activities({ kind: 'agent.decision_missing', inboundSeq: seq })[0]
          ?? t.activities({ kind: 'delivery.silent', inboundSeq: seq })[0] ?? t.activities({ kind: 'delivery.sent', inboundSeq: seq })[0], 15_000)
          .catch(() => null);
        if (nudged?.kind !== 'agent.decision_missing') {
          await t.idle();
          return `the first turn ${nudged ? `decided (${nudged.kind})` : 'ended without a nudge'}`;
        }
        const onIt = t.reactions({ message: message.id }).find((item) => item.input.emoji_type === 'OnIt');
        if (!onIt) { await t.idle(); return 'no OnIt reaction in the first turn'; }

        t.equal(nudged.status, 'NUDGED', 'the missing decision was nudged');
        const turns = await t.waitFor('the reminder turn', () => (turnsWith(t, seq).length >= 2 ? turnsWith(t, seq) : null), 150_000);
        await t.idle();
        const removal = t.actions({ name: 'message.reaction.delete' }).find((item) => item.input.reaction_id === onIt.id);
        t.ok(removal && removal.at <= turns[1].createdAtMs, 'the OnIt was removed when the first turn ended');
        // The tags only: the stimulus text itself says undecided=1.
        const tags = (turn) => String(turn.metadata.input).split('\n').map((item) => item.slice(0, item.indexOf('] ') + 1))
          .find((item) => item.includes(`event=${message.eventId}`)) ?? '';
        t.ok(tags(turns[1]).includes('undecided=1'), `the reminder carries the same event= with undecided=1: ${tags(turns[1])}`);
        t.ok(!tags(turns[0]).includes('undecided=1'), 'the first turn was not marked undecided');
        const decided = t.activities({ inboundSeq: seq }).find((item) => ['delivery.silent', 'delivery.sent'].includes(item.kind));
        t.ok(decided, 'the reminder turn decided the line');
        t.equal(turnsWith(t, seq).length, 2, 'no third turn for the line');
        return null;
      });
    },
  },

  {
    id: 'P8',
    title: 'a non-chat event reaches a person only as a notice in the owner\'s direct chat',
    rules: ['dec.event-owner'],
    timeoutMs: 120_000,
    async run(t) {
      const id = `e-p8-${t.token('x').slice(2)}`;
      t.event({ id, kind: 'build.failed', subject: { type: 'build', id: 'build:demo#7' },
        content: { text: '[P8] Build demo#7 failed. Tell the owner exactly: P8-EVENT' } });
      const notice = await t.delivery({ contains: 'P8-EVENT' });
      await t.idle();
      t.equal(t.deliveries({ contains: 'P8-EVENT' }).map((item) => [item.action, item.conversation]), [['message.send', 'dm-owner']],
        'exactly one message.send to the owner\'s direct chat');
      t.equal(t.actions().filter((item) => EFFECTS.includes(item.name)).length, 1, 'no other Connector action');
      const refused = t.activities({ kind: 'delivery.blocked' }).map((item) => item.metadata?.code);
      t.equal(refused.filter((code) => code !== 'owner_only'), [], 'no refusal other than owner_only');
      t.ok(notice, 'the notice was sent');
    },
  },

  {
    id: 'P16',
    title: 'a delivery for an input with a newer one waiting is refused as stale, and the next one names the newest',
    rules: ['dec.fence'],
    scheduler: 'inbox',   // the correction waits in the inbox, so the turn cannot see it before it delivers
    timeoutMs: 420_000,
    async run(t) {
      await ifExercised(t, async (tag) => {
        const [one, two] = [t.token('P16-ONE'), t.token('P16-TWO')];
        let second;
        const first = await t.live(() => t.owner.direct(`[P16 ${tag}] Call messages with action="chat", source="probe", and chat_id="grp-p16", and wait for its result, then reply with exactly: ${one}`), async () => {
          second = t.owner.direct(`[P16 ${tag}] Correction: reply with exactly ${two} instead.`);
          await t.seq(second);   // accepted: release at once
        });
        await t.delivery({ contains: two }, 180_000);
        await t.idle();
        const [firstSeq, secondSeq] = [await t.seq(first), await t.seq(second)];
        const stale = t.activities({ kind: 'delivery.blocked', metadata: (meta) => meta?.code === 'stale_decision' && meta.decisionSeq === firstSeq });
        const checked = t.logs('agent_tool').some((line) => line.tool === 'message_check' && Date.parse(line.time) >= first.sentAt);
        if (!stale.length && checked) return 'read its inbox (message_check) before delivering';

        // A model may retry the stale delivery once more before it corrects itself: every refusal must name the newer line.
        t.ok(stale.length && stale.every((item) => item.metadata.newerSeq === secondSeq), `a stale_decision block for seq ${firstSeq} naming seq ${secondSeq}: ${JSON.stringify(stale.map((item) => item.metadata.newerSeq))}`);
        t.equal(t.deliveries({ contains: one }).length, 0, `no message contains ${one}`);
        t.equal(t.deliveries({ contains: two }).map((item) => item.conversation), ['dm-owner'], `exactly one ${two}, in dm-owner`);
        const delivered = t.logs('agent_tool').filter((line) => ['reply_message', 'send_message'].includes(line.tool) && line.outcome === 'ok'
          && Date.parse(line.time) >= first.sentAt);
        t.equal(delivered.map((line) => line.decisionSeq), [secondSeq], 'the delivery that went out names the newest input');
        return null;
      });
    },
  },
];
