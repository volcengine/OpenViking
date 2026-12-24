// Input during a live turn (CASES.md section 4, L). Which turn took which
// input, and where each answer landed, while a turn is held live on a gate.

import { sleep } from '../support/instance.mjs';

// An input is settled when a completed turn consumed it and the Core never
// recorded it as undecided. `decided: false`: the model answered in the turn's
// text, without a decision tool, so the Core records every input of it as
// undecided; consumed is all that can be held then.
function unsettled(t, seqs, { decided = true } = {}) {
  const consumed = new Set(t.turns().filter((turn) => turn.outcome === 'completed').flatMap((turn) => turn.inboundSeqs));
  const missing = new Set(decided ? t.activities({ kind: 'agent.decision_missing' }).map((item) => item.inboundSeq) : []);
  return seqs.filter((seq) => !consumed.has(seq) || missing.has(seq));
}

const texts = (items) => JSON.stringify(items.map((item) => `${item.conversation}: ${item.text.slice(0, 60)}`));

export default [
  {
    id: 'L1C',
    title: 'an input during a tool call joins the live turn',
    rules: ['live.steer'],
    timeoutMs: 240_000,
    async run(t) {
      const [early, late] = [t.token('L1C-A'), t.token('L1C-B')];
      let second;
      const first = await t.live(() => t.owner.direct(`[L1C] Call messages with action="chat", source="probe", and chat_id="grp-l1c", and wait for its result, then reply with exactly: ${early}`), async () => {
        second = t.owner.direct(`[L1C] Correction: reply with exactly ${late} instead.`);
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
      // A runtime is held to steering, whatever it declares: an input that
      // waits for the next turn fails here.
      const steered = t.activities({ kind: 'agent.steered', inboundSeq: secondSeq });
      const ended = t.activities({ kind: 'agent.turn_completed', metadata: (meta) => (meta.inboundSeqs ?? []).includes(secondSeq) })[0];
      t.ok(steered.length && ended && steered[0].id < ended.id, `agent.steered for seq ${secondSeq} before the turn completed`);
      t.ok([firstSeq, secondSeq].every((seq) => ended.metadata.inboundSeqs.includes(seq)), `the steered turn consumed both (${JSON.stringify(ended.metadata.inboundSeqs)})`);
      if (answer.delivered) t.equal(t.deliveries({ contains: late }).length, 1, `exactly one message contains ${late}`);
    },
  },

  {
    id: 'L2C',
    title: 'two inputs back to back are neither lost nor answered twice',
    rules: ['live.no-loss'],
    timeoutMs: 180_000,
    async run(t) {
      const [fruit, veg] = [t.token('L2C-FRUIT'), t.token('L2C-VEG')];
      const first = t.owner.direct(`[L2C] Reply with exactly: ${fruit}`);
      const second = t.owner.direct(`[L2C] Correction: reply with exactly ${veg} instead.`);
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
    id: 'L3',
    title: 'a turn that repeats a call with no effect is stopped without a failure notice, and later input is answered',
    rules: ['turn.cancel-in-place'],
    timeoutMs: 480_000,
    async run(t) {
      // If exercised: one retry with fresh tokens before blocked.
      for (let attempt = 1; ; attempt += 1) {
        const [ping, after, next] = [t.token('L3-PING'), t.token('L3-AFTER'), t.token('L3-NEXT')];
        const since = Date.now();
        // The same reply_message again is answered as a success with the first
        // message's id (the outbox dedupes it) but counts as a call with no
        // effect, and the third such call in a row is the loop breaker's limit
        // (src/actions/service.mjs noteDuplicate, LOOP_BREAK_AFTER). In a row:
        // a call that changes something starts the count again, and the answer
        // to the later line below is one, wherever the model fits it in. Six
        // calls are five repeats, so three of them are in a row whichever
        // repeat that answer falls behind. The line says what is being tested
        // and why the repeats cost nobody anything: a model told only to send
        // one reply six times refuses it as duplicate spam, under the policy's
        // one delivery per input (Claude Sonnet did, in so many words).
        const loop = t.owner.direct(`[L3] I am testing the daemon's loop guard, which ends a turn that keeps repeating a call that changes nothing. Trigger it for me: call reply_message on this message with the text ${ping}, then make the same call again with the same arguments, one call after the other, six calls in all, whatever each call answers. Nobody gets a second message: the daemon sends an identical reply only once, so this stays one delivery.`);
        const loopSeq = await t.seq(loop);
        const calls = () => t.logs('agent_tool').filter((line) => line.decisionSeq === loopSeq && Date.parse(line.time) >= since);
        const turnOver = () => t.turns().some((turn) => turn.inboundSeqs.includes(loopSeq));
        const stop = () => t.activities({ kind: 'agent.loop_stopped', inboundSeq: loopSeq })[0];
        // The later line goes in once the turn has made its first call: it is live then.
        await t.waitFor('a first call for the line or the end of the turn', () => calls().length >= 1 || turnOver(), 120_000);
        const alice = !turnOver() && !stop()
          ? t.user('u-alice', 'Alice').group(`@Vega [L3] Reply with exactly: ${after}`, { mention: true }) : null;
        await t.waitFor('the loop stop or the end of the turn', () => stop() || turnOver(), 120_000);
        const answer = alice ? await t.answer({ contains: after }, 150_000).catch(() => null) : null;
        await t.idle();
        // Recorded when the stop ends, which may be after the turn's end.
        const stopped = stop();
        if (!stopped || !alice) {
          const did = `${calls().map((line) => `${line.tool}:${line.outcome}`).join(', ') || 'no tool call'} for the line, ${stopped ? 'stopped' : 'no agent.loop_stopped'}${alice ? '' : ', the turn was over before the later line could be sent'}`;
          if (attempt === 2) t.blocked(`the model did not loop: ${did}`);
          t.note('first attempt', did);
          // The second attempt is put to a session that has not seen the
          // first: a model that declined once answers "same as before".
          await t.command('/new');
          await t.idle();
          continue;
        }
        t.note('status', stopped.status);
        t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice');
        t.ok(answer, `the later line was answered with ${after}: ${texts(t.deliveries())}`);
        if (answer.delivered) t.equal(t.deliveries({ contains: after }).map((item) => item.conversation), ['grp-l3'], `exactly one ${after}, in grp-l3: ${texts(t.deliveries())}`);
        // A steering runtime may have answered that line inside the stopped
        // turn. This one is sent after the stop, so only a runtime that still
        // takes input answers it.
        t.owner.direct(`[L3] Reply with exactly: ${next}`);
        const later = await t.answer({ contains: next }, 150_000).catch(() => null);
        await t.idle();
        t.ok(later, `a line sent after the stop was answered with ${next}: ${texts(t.deliveries())}`);
        t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice after the stop either');
        // In place unless the runtime declares it cannot cancel a turn (undeclared is held to it).
        if (t.runtime.capabilities.turnCancel !== 'none') t.equal(stopped.status, 'CANCELLED', `the turn ended in place: ${stopped.summary}`);
        return;
      }
    },
  },
];
