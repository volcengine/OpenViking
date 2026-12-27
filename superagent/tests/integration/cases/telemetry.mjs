// Telemetry (CASES.md section 4, T): a best-effort observability inventory,
// not a guarantee of a complete trace or identical data across runtimes.
// T1 checks turn/runtime/input/outcome/duration and tool events from /api/activity
// (persisted in superagent.sqlite3, activities), plus agent_tool execution logs.
// Token counts are asserted only when the runtime does not declare usage: 'none';
// that declared absence is reported as a note, NOT verified usage coverage.
// T2 checks that a recorded tool input retains nested schedule/delivery fields;
// it does not prove every tool call, result or protocol frame is captured.
// A model that never successfully calls the T2 tool is blocked, not covered.
// Keep unsupported, unexercised and verified observations distinct when reporting.
// These cases describe the available diagnostics; they are not core acceptance.

export default [
  {
    id: 'T1',
    title: 'observability: turn metadata, tool events and usage where supported',
    rules: ['tel.turn', 'tel.tools', 'tel.usage'],
    timeoutMs: 120_000,
    async run(t) {
      const message = t.owner.direct('[T1] Call get_time, then reply with exactly: T1-OK');
      const answer = await t.answer({ contains: 'T1-OK' });
      const seq = await t.seq(message);
      await t.idle();
      const started = t.activities({ kind: 'agent.turn_started' }).find((item) => item.metadata?.inboundSeqs?.includes(seq));
      const completed = t.activities({ kind: 'agent.turn_completed' }).find((item) => item.metadata?.inboundSeqs?.includes(seq));
      t.ok(started && completed, 'the turn has a start and an end');
      t.equal(started.metadata.runtime, t.runtime.id, 'turn_started names the runtime under test');
      t.ok(String(started.metadata.input).includes('[T1] Call get_time'), 'turn_started holds the line');
      t.equal(started.metadata.inboundSeqs, [seq], 'turn_started holds the stimulus seq');
      const tool = t.activities({ kind: 'agent.tool_called' }).find((item) => /get_time/.test(item.metadata?.toolName ?? item.summary));
      t.ok(tool && started.id < tool.id && tool.id < completed.id, 'agent.tool_called names get_time between start and end');
      t.equal(completed.status, 'completed', 'turn_completed status completed');
      t.equal(completed.metadata.inboundSeqs, [seq], 'turn_completed holds the same seq');
      t.ok(completed.metadata.durationMs > 0, 'turn_completed has a duration');
      // A runtime that declares it reports no usage is not held to it; undeclared is held.
      if (t.runtime.capabilities.usage === 'none') t.note('usage', 'declared none, not asserted');
      else {
        for (const field of ['inputTokens', 'outputTokens']) {
          t.ok(Number.isFinite(completed.metadata[field]), `turn_completed carries numeric ${field}: ${completed.metadata[field]}`);
        }
      }
      const logged = t.logs('agent_tool');
      const time = logged.find((line) => line.tool === 'get_time');
      t.ok(time?.outcome === 'ok' && time.runtime === t.runtime.id, `agent_tool for get_time, ok, with the runtime: ${JSON.stringify(time)}`);
      const delivery = logged.find((line) => ['reply_message', 'send_message'].includes(line.tool));
      if (answer.delivered) {
        t.ok(delivery?.outcome === 'ok' && delivery.runtime === t.runtime.id && delivery.decisionSeq === seq,
          `agent_tool for the delivery, ok, with the runtime and decisionSeq ${seq}: ${JSON.stringify(delivery)}`);
      }
    },
  },

  {
    id: 'T2',
    title: 'observability: a recorded timer call retains nested input fields',
    rules: ['tel.tool-input'],
    timeoutMs: 180_000,
    async run(t) {
      // timer(action="create") takes nested input (a schedule and a delivery). A harness
      // may hand such input over in pieces: the record has to wait for all of
      // it. The timer is a day away and never fires in a run.
      const [task, at] = [t.token('T2-TASK'), new Date(Date.now() + 86_400_000).toISOString().replace(/\.\d+Z$/, 'Z')];
      t.owner.direct(`[T2] Create a one-time timer with timer (action="create") that fires at ${at} and delivers to this chat. Its task: send exactly "${task}" here. Then reply with exactly: T2-OK`);
      await t.answer({ contains: 'T2-OK' });
      await t.idle();
      const calls = t.logs('agent_tool').filter((line) => line.tool === 'create_timer' || (line.tool === 'timer' && line.action === 'create'));
      if (!calls.some((line) => line.outcome === 'ok')) {
        t.blocked(`the model made no timer create call that succeeded: ${JSON.stringify(calls.map((line) => `${line.outcome}: ${line.error ?? ''}`))}`);
      }
      const inputs = t.activities({ kind: 'agent.tool_called' })
        .filter((item) => {
          const label = `${item.metadata?.toolName ?? ''} ${item.summary ?? ''}`;
          const input = String(item.metadata?.input ?? '');
          return /create_timer/.test(label) || (/(?:^|[:/_\s])timer\b/.test(label) && /"action"\s*:\s*"create"/.test(input));
        })
        .map((item) => String(item.metadata?.input ?? ''));
      t.ok(inputs.length >= 1 && inputs.length <= calls.length, `agent.tool_called names timer create, no more often than it was called (${calls.length}): ${inputs.length}`);
      t.ok(inputs.some((input) => input.includes(task) && /schedule|run_at/.test(input) && /delivery/.test(input)),
        `a recorded call holds the task text, the schedule and the delivery: ${inputs.join(' | ').slice(0, 500)}`);
    },
  },
];
