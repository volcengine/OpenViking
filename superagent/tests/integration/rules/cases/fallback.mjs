// Automatic fallback (rules/CASES.md section 4, P18). The primary runtime's
// model requests all fail and the fallback runtime's do not, so what is judged
// is the Core's automatic retry: the input is answered once, on the fallback,
// and the person who sent it is not told the turn failed. The retry is the
// Core's logic and runs once, on the reference runtime; whether each runtime
// reports the 429 it needs is the runtime case F1C.
//
// The outage is injected, not waited for (`support/fault.mjs`): a local
// gateway answers every model request of the runtime under test with an
// ordinary 429. Going back to the primary after a while is not judged here.

import { injectModelFault } from '../../support/fault.mjs';

// Prepared before this case's Core starts (run.mjs, a case's `instance`).
let fault = null;

export default [
  {
    id: 'P18',
    title: 'a model outage on the primary runtime is answered once by the fallback, with no failure notice to the sender',
    rules: ['fallback.auto'],
    timeoutMs: 480_000,
    // Its Core has no working model route by design: asking it for one word
    // first would call the runtime unavailable and block the case.
    preflight: false,
    async instance(runtime) {
      fault = await injectModelFault(runtime, { fallback: true });
      return fault;
    },
    async run(t) {
      const token = t.token('P18-OK');
      const message = t.owner.direct(`[P18] Reply with exactly: ${token}`);
      const seq = await t.seq(message);
      const answer = await t.answer({ contains: token }, 300_000).catch(() => null);
      await t.idle();

      const switched = t.activities({ kind: 'agent.fallback', status: 'SWITCHED' });
      t.note('model requests that hit the fault gateway', fault.gateway.requests.length);
      t.note('fallback', t.activities({ kind: 'agent.fallback' }).map((item) => `${item.status}: ${String(item.summary ?? '').slice(0, 80)}`));
      t.note('owner notices', t.deliveries({ conversation: 'dm-owner' })
        .filter((item) => /运行异常|已自动切换|处理失败|处理异常/.test(item.text)).map((item) => item.text.split('\n')[0].slice(0, 100)));

      // The outage has to have happened before anything follows from the rest.
      if (!fault.gateway.requests.length) {
        t.blocked(`the primary's model requests never reached the fault gateway, so no outage was injected (${fault.how}); what the runtime said: ${await t.said()}`, 'host');
      }
      // An ordinary 429 reached the CLI: the runtime reports the status and
      // the Core retries on the fallback, whatever words the CLI has for it.
      t.ok(switched.length, `the outage led to an automatic fallback (agent.fallback SWITCHED); what the runtime said: ${await t.said()}`);

      t.ok(answer, `the input was answered with ${token} after the fallback`);
      const answers = t.answers({ contains: token });
      t.equal(answers.length, 1, `exactly one answer carries ${token}: ${JSON.stringify(answers.map((item) => item.text.slice(0, 60)))}`);
      const took = t.activities({ kind: 'agent.turn_started' }).filter((item) => (item.metadata.inboundSeqs ?? []).includes(seq));
      t.ok(took.some((item) => item.metadata.runtime === fault.fallback),
        `a turn on ${fault.fallback} took the input: ${JSON.stringify(took.map((item) => item.metadata.runtime))}`);
      // The sender is told nothing: the notice the product does send is the
      // owner's, and it says the switch happened (src/notices.mjs:202-283).
      t.equal(t.activities({ kind: 'agent.failure_notice' }).length, 0, 'no failure notice');
      t.equal(t.deliveries({ contains: '这一轮处理异常' }).length, 0, 'the sender was not told that the turn failed');
      t.equal(t.deliveries({ contains: 'Runtime 处理失败' }).length, 0, 'no runtime-failure notice went out');
    },
  },
];
