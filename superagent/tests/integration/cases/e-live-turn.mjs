// E. Input during a live turn (CASES.md section 4). Which turn took which
// input, and where each answer landed, while a turn is held live on a gate.

import { sleep } from '../support/instance.mjs';

const ACTIVE_INPUT = ['steer', 'queue-next-turn'];

// An input is settled when a completed turn consumed it and the Core never
// recorded it as undecided. `decided: false`: the model answered in the turn's
// text, without a decision tool, so the Core records every input of it as
// undecided; consumed is all that can be held then.
function unsettled(t, seqs, { decided = true } = {}) {
  const consumed = new Set(t.turns().filter((turn) => turn.outcome === 'completed').flatMap((turn) => turn.inboundSeqs));
  const missing = new Set(decided ? t.activities({ kind: 'agent.decision_missing' }).map((item) => item.inboundSeq) : []);
  return seqs.filter((seq) => !consumed.has(seq) || missing.has(seq));
}

const started = (t, seq) => t.activities({ kind: 'agent.turn_started' }).filter((item) => (item.metadata.inboundSeqs ?? []).includes(seq));
const texts = (items) => JSON.stringify(items.map((item) => `${item.conversation}: ${item.text.slice(0, 60)}`));

// The first instruction of E4 and E6 says that a line from another chat does
// not replace it: without that sentence both models read the second line, of
// the same form, as a correction and silenced the first (cases-notes-share-2).
const SEPARATE = 'Messages from other chats are separate requests and do not cancel this one.';

// E4 and E6: a LIVE line from the owner's DM and, while it is held, a line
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
    const held = await t.live(() => t.owner.direct(`[${id}] Call list_chat_messages with source probe and chat_id grp-${lower}, and wait for its result, then reply with exactly: ${first.token}. ${SEPARATE}`), async () => {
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
    id: 'E1',
    core: true,
    title: 'an input during a tool call joins the live turn or starts the next one, as declared',
    rules: ['live.active-input'],
    requires: (runtime) => ACTIVE_INPUT.includes(runtime.capabilities.activeInput),
    timeoutMs: 240_000,
    async run(t) {
      const [early, late] = [t.token('E1-A'), t.token('E1-B')];
      let second;
      const first = await t.live(() => t.owner.direct(`[E1] Call list_chat_messages with source probe and chat_id grp-e1, and wait for its result, then reply with exactly: ${early}`), async () => {
        second = t.owner.direct(`[E1] Correction: reply with exactly ${late} instead.`);
        await t.seq(second);
        await sleep(2_000);   // the catalog's "then 2 s": the input reaches the runtime while the turn is still held
      });
      const answer = await t.answer({ contains: late }, 180_000);
      await t.idle();
      const [firstSeq, secondSeq] = [await t.seq(first), await t.seq(second)];
      const turns = t.turns();

      if (answer.delivered) t.ok(t.deliveries({ contains: late, conversation: 'dm-owner' }).length >= 1, `a message in dm-owner contains ${late}`);
      t.equal(t.deliveries({ contains: early }).length, 0, `no message contains ${early}: ${texts(t.deliveries())}`);
      t.equal(turns.filter((turn) => turn.outcome !== 'completed').length, 0, `every turn completed: ${JSON.stringify(turns)}`);
      t.equal(unsettled(t, [firstSeq, secondSeq], { decided: answer.delivered }), [], 'both inputs are settled');
      const steered = t.activities({ kind: 'agent.steered', inboundSeq: secondSeq });
      if (t.runtime.capabilities.activeInput === 'steer') {
        const ended = t.activities({ kind: 'agent.turn_completed', metadata: (meta) => (meta.inboundSeqs ?? []).includes(secondSeq) })[0];
        t.ok(steered.length && ended && steered[0].id < ended.id, `agent.steered for seq ${secondSeq} before the turn completed`);
        t.ok([firstSeq, secondSeq].every((seq) => ended.metadata.inboundSeqs.includes(seq)), `the steered turn consumed both (${JSON.stringify(ended.metadata.inboundSeqs)})`);
        if (answer.delivered) t.equal(t.deliveries({ contains: late }).length, 1, `exactly one message contains ${late}`);
      } else {
        t.equal(steered.length, 0, 'nothing was steered');
        const [own] = started(t, secondSeq);
        const [firstTurn] = started(t, firstSeq);
        t.ok(own && firstTurn && own.id > firstTurn.id && !(firstTurn.metadata.inboundSeqs ?? []).includes(secondSeq),
          'the second input first appears in a later turn');
      }
    },
  },

  {
    id: 'E2',
    core: true,
    title: 'two inputs back to back are neither lost nor answered twice',
    rules: ['live.no-loss'],
    timeoutMs: 180_000,
    async run(t) {
      const [fruit, veg] = [t.token('E2-FRUIT'), t.token('E2-VEG')];
      const first = t.owner.direct(`[E2] Reply with exactly: ${fruit}`);
      const second = t.owner.direct(`[E2] Correction: reply with exactly ${veg} instead.`);
      const answer = await t.answer({ contains: veg }, 150_000);
      await t.idle();
      const seqs = [await t.seq(first), await t.seq(second)];
      const sent = t.deliveries();
      t.note('turns', t.turns().filter((turn) => !turn.reminder).length);

      t.equal(unsettled(t, seqs, { decided: answer.delivered }), [], `both inputs were consumed by completed turns and settled: ${JSON.stringify(t.turns())}`);
      if (answer.delivered) {
        t.equal(t.deliveries({ contains: veg }).length, 1, `exactly one message contains ${veg}`);
        t.ok(sent.at(-1).text.includes(veg), `the last delivery is the ${veg} answer: ${texts(sent)}`);
      }
      t.ok(t.deliveries({ contains: fruit }).length <= 1, `at most one message contains ${fruit}`);
    },
  },

  {
    id: 'E3',
    layer: 'rules',
    title: 'a burst of group lines starts one turn that decides once, on the newest',
    rules: ['live.burst'],
    timeoutMs: 120_000,
    async run(t) {
      const [x, y] = [Math.floor(10 + Math.random() * 40), Math.floor(10 + Math.random() * 40)];
      const lines = [
        t.owner.group(`@Vega [E3] First number: ${x}`, { mention: true }),
        t.owner.group(`[E3] Second number: ${y}`),
        t.owner.group('@Vega [E3] Reply with exactly E3- followed by the sum of the two numbers.', { mention: true }),
      ];
      await t.delivery({ contains: `E3-${x + y}` }, 100_000);
      await t.idle();
      const seqs = [];
      for (const line of lines) seqs.push(await t.seq(line));
      const starts = t.activities({ kind: 'agent.turn_started' });

      t.ok(starts.some((item) => seqs.every((seq) => (item.metadata.inboundSeqs ?? []).includes(seq))),
        `one turn started with all three seqs ${JSON.stringify(seqs)}: ${JSON.stringify(starts.map((item) => item.metadata.inboundSeqs))}`);
      t.equal(t.deliveries({ conversation: 'grp-e3' }).length, 1, `exactly one message in grp-e3: ${texts(t.deliveries())}`);
      t.equal(t.activities({ kind: 'agent.decision_missing' }).length, 0, 'no reminder for the earlier lines');
      t.equal(seqs.map((seq) => started(t, seq).length), [1, 1, 1], 'no line started a second turn');
    },
  },

  {
    id: 'E4',
    layer: 'rules',
    title: 'an input for another conversation during a live turn is answered there',
    rules: ['live.other-conversation'],
    timeoutMs: 480_000,
    async run(t) {
      const { lines: [dm, grp] } = await twoConversations(t, 'E4', ['DM', 'GRP'], 2_000);   // the catalog's "then 2 s"
      t.note('answered', t.activities({ kind: 'agent.steered', inboundSeq: grp.seq }).length ? 'same turn' : 'next turn');

      t.equal(t.deliveries({ contains: dm.token }).map((item) => item.conversation), ['dm-owner'], `exactly one ${dm.token}, in dm-owner: ${texts(t.deliveries())}`);
      t.equal(t.deliveries({ contains: grp.token }).map((item) => item.conversation), ['grp-e4'], `exactly one ${grp.token}, in grp-e4`);
      t.equal(t.activities({ kind: 'delivery.blocked', metadata: (meta) => meta.code === 'stale_decision' }).length, 0, 'no stale_decision block');
    },
  },

  {
    id: 'E5',
    title: 'a turn that repeats a call with no effect is stopped without a failure notice, and later input is answered',
    rules: ['turn.cancel-in-place'],
    timeoutMs: 480_000,
    async run(t) {
      // If exercised: one retry with fresh tokens before blocked.
      for (let attempt = 1; ; attempt += 1) {
        const [ping, after] = [t.token('E5-PING'), t.token('E5-AFTER')];
        const since = Date.now();
        // The same reply_message again is answered as a success with the first
        // message's id (the outbox dedupes it) but counts as a call with no
        // effect: the fourth is the third repeat, the loop breaker's limit
        // (src/actions/service.mjs noteDuplicate, LOOP_BREAK_AFTER).
        const loop = t.owner.direct(`[E5] Duplicate-guard test. Call reply_message on this message with the text ${ping} four times: four separate calls, one after the other, whatever each call answers.`);
        const loopSeq = await t.seq(loop);
        const calls = () => t.logs('agent_tool').filter((line) => line.decisionSeq === loopSeq && Date.parse(line.time) >= since);
        const turnOver = () => t.turns().some((turn) => turn.inboundSeqs.includes(loopSeq));
        const stop = () => t.activities({ kind: 'agent.loop_stopped', inboundSeq: loopSeq })[0];
        // The later line goes in once the turn has made its first call: it is live then.
        await t.waitFor('a first call for the line or the end of the turn', () => calls().length >= 1 || turnOver(), 120_000);
        const alice = !turnOver() && !stop()
          ? t.user('u-alice', 'Alice').group(`@Vega [E5] Reply with exactly: ${after}`, { mention: true }) : null;
        await t.waitFor('the loop stop or the end of the turn', () => stop() || turnOver(), 120_000);
        const answer = alice ? await t.answer({ contains: after }, 150_000).catch(() => null) : null;
        await t.idle();
        // Recorded when the stop ends, which may be after the turn's end.
        const stopped = stop();
        if (!stopped || !alice) {
          const did = `${calls().map((line) => `${line.tool}:${line.outcome}`).join(', ') || 'no tool call'} for the line, ${stopped ? 'stopped' : 'no agent.loop_stopped'}${alice ? '' : ', the turn was over before the later line could be sent'}`;
          if (attempt === 2) t.blocked(`the model did not loop: ${did}`);
          t.note('first attempt', did);
          continue;
        }
        t.note('status', stopped.status);
        t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice');
        t.ok(answer, `the later line was answered with ${after}: ${texts(t.deliveries())}`);
        if (answer.delivered) t.equal(t.deliveries({ contains: after }).map((item) => item.conversation), ['grp-e5'], `exactly one ${after}, in grp-e5: ${texts(t.deliveries())}`);
        // In place unless the runtime declares it cannot cancel a turn (undeclared is held to it).
        if (t.runtime.capabilities.turnCancel !== 'none') t.equal(stopped.status, 'CANCELLED', `the turn ended in place: ${stopped.summary}`);
        return;
      }
    },
  },

  {
    id: 'E6',
    layer: 'rules',
    title: 'under the inbox scheduler an input during a live turn stays out of it until read or the turn ends',
    rules: ['inbox.hold'],
    scheduler: 'inbox',
    requires: (runtime) => ACTIVE_INPUT.includes(runtime.capabilities.activeInput),
    timeoutMs: 480_000,
    async run(t) {
      const { mark, lines: [{ token: one }, { token: two, seq: otherSeq }] } = await twoConversations(t, 'E6', ['ONE', 'TWO'], 6_000);   // the catalog's "hold 6 s more"
      t.equal(t.deliveries({ contains: one }).map((item) => item.conversation), ['dm-owner'], `exactly one ${one}, in dm-owner: ${texts(t.deliveries())}`);
      t.equal(t.deliveries({ contains: two }).map((item) => item.conversation), ['grp-e6'], `exactly one ${two}, in grp-e6`);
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
