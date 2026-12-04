// H. Telemetry: what the activity feed and the Core's log record of one turn.
// CASES.md section 4 H. Only what every runtime shares (CASES.md section 7.6).

export default [
  {
    id: 'H1',
    title: 'one turn is recorded with its runtime, input, tools, outcome and usage',
    rules: ['tel.turn', 'tel.tools', 'tel.usage'],
    timeoutMs: 120_000,
    async run(t) {
      const message = t.owner.direct('[H1] Call get_time, then reply with exactly: H1-OK');
      await t.delivery({ contains: 'H1-OK' });
      const seq = await t.seq(message);
      await t.idle();
      const started = t.activities({ kind: 'agent.turn_started' }).find((item) => item.metadata?.inboundSeqs?.includes(seq));
      const completed = t.activities({ kind: 'agent.turn_completed' }).find((item) => item.metadata?.inboundSeqs?.includes(seq));
      t.ok(started && completed, 'the turn has a start and an end');
      t.equal(started.metadata.runtime, t.runtime.id, 'turn_started names the runtime under test');
      t.ok(String(started.metadata.input).includes('[H1] Call get_time'), 'turn_started holds the line');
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
      t.ok(delivery?.outcome === 'ok' && delivery.runtime === t.runtime.id && delivery.decisionSeq === seq,
        `agent_tool for the delivery, ok, with the runtime and decisionSeq ${seq}: ${JSON.stringify(delivery)}`);
    },
  },
];
