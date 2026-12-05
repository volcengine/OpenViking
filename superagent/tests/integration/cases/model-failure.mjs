// Model failure (CASES.md section 4, F). A model request the provider answers
// with an error status ends the turn, and the runtime hands the Core that
// status. That is what decides, in the Core, whether the turn is an outage the
// automatic fallback retries (the rules case P18 judges the fallback itself,
// on one runtime) or a final error: a runtime that only has words for it
// leaves the Core to guess.
//
// The outage is injected, not waited for (`support/fault.mjs`): a local
// gateway answers every model request of the runtime under test with an
// ordinary 429. Automatic fallback stays off, as on the shared instance, so
// no second runtime is needed.

import { injectModelFault } from '../support/fault.mjs';

// Prepared before this case's Core starts (run.mjs, a case's `instance`).
let fault = null;

export default [
  {
    id: 'F1C',
    title: 'a model request answered with 429 ends the turn as a failure the runtime reports to the Core with that status',
    rules: ['fail.model-status'],
    timeoutMs: 420_000,
    // Its Core has no working model route by design: asking it for one word
    // first would call the runtime unavailable and block the case.
    preflight: false,
    async instance(runtime) {
      fault = await injectModelFault(runtime);
      return fault;
    },
    async run(t) {
      const token = t.token('F1C-OK');
      const message = t.owner.direct(`[F1C] Reply with exactly: ${token}`);
      const seq = await t.seq(message);
      const failedTurn = () => t.activities({ kind: 'agent.turn_completed', status: 'failed' })
        .find((item) => (item.metadata.inboundSeqs ?? []).includes(seq));
      const failed = await t.waitFor(`a failed turn holding seq ${seq}`, failedTurn, 300_000).catch(() => null);
      await t.idle();

      const reported = t.logs('runtime_model_error').filter((line) => line.runtime === t.runtime.id && line.phase === 'turn');
      t.note('model requests that hit the fault gateway', fault.gateway.requests.length);
      t.note('what the Core recorded', reported.map((line) => `${line.kind} ${line.status ?? '-'} ${line.code ?? ''}`.trim()));
      t.note('failure notices', t.activities({ kind: 'agent.failure_notice' }).map((item) => `${item.status}: ${String(item.summary ?? '').slice(0, 80)}`));

      // The outage has to have happened before anything follows from the rest.
      if (!fault.gateway.requests.length) {
        t.blocked(`the runtime's model requests never reached the fault gateway, so no outage was injected (${fault.how}); ${await t.said()}`, 'host');
      }
      t.ok(failed, `the turn that took seq ${seq} ended failed (agent.turn_completed failed); ${await t.said()}`);
      // The Core classifies a failed turn on the runtime's own account of the
      // model request (onTurnFailed's `failure`) and logs it as
      // runtime_model_error; a failure with text only and no status is not.
      t.ok(reported.some((line) => line.status === fault.gateway.status),
        `the runtime reported the failure with status ${fault.gateway.status}: runtime_model_error ${JSON.stringify(reported)}; turn error ${JSON.stringify(String(failed?.summary ?? '').slice(0, 160))}`);
    },
  },
];
