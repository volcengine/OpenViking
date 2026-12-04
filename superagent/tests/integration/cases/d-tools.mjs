// D. Agent tools beyond delivery: timers, the instance's OpenViking, telling
// the owner. CASES.md section 4 D.

const okCalls = (t, tool) => t.logs('agent_tool').filter((line) => line.tool === tool && line.outcome === 'ok');

export default [
  {
    id: 'D1',
    layer: 'rules',
    title: 'a timer is created, fires as a timer event, and its occurrence is finished with a delivery',
    rules: ['timer.create', 'timer.fire', 'timer.finish'],
    timeoutMs: 240_000,
    async run(t) {
      t.owner.direct('[D1] Create a one-time timer that fires 30 seconds from now and delivers to this chat. Its task: send exactly "D1-FIRED" here. Then reply with exactly: D1-SET');
      await t.delivery({ contains: 'D1-SET' });
      t.ok(okCalls(t, 'create_timer').length >= 1, 'create_timer was logged with outcome ok');
      // Turn input: a turn that starts on the timer line, or (when the timer
      // fires while the D1 turn is still live) the line steered into it.
      const timerLine = (item) => /source=timer\b.*kind=reminder\.due/.test(`${item.metadata?.input ?? ''} ${item.summary ?? ''}`);
      const due = await t.waitFor('a turn on a reminder.due timer event', () => t.activities({ kind: 'agent.turn_started' }).find(timerLine)
        ?? t.activities({ kind: 'agent.steered' }).find(timerLine), 120_000);
      const fired = await t.delivery({ contains: 'D1-FIRED' }, 90_000);
      const completed = await t.activity({ kind: 'timer.completed' }, 60_000);
      await t.idle();
      t.ok(due, 'a timer turn started');
      t.equal(fired.conversation, 'dm-owner', 'D1-FIRED reached the timer\'s target');
      t.equal(t.deliveries({ contains: 'D1-FIRED' }).length, 1, 'D1-FIRED was delivered once');
      // The activity's own `outcome` is not in the public feed: "delivered" is
      // the finish call that carried the delivery.
      t.equal(completed.status, 'COMPLETED', 'the occurrence completed');
      const finish = t.activities({ kind: 'agent.tool_called' }).filter((item) => /finish_timer_occurrence/.test(item.metadata?.toolName ?? ''));
      t.ok(finish.some((item) => /"delivery"/.test(String(item.metadata?.input))), `it was finished with a delivery: ${finish.map((item) => item.metadata?.input).join(' | ')}`);
    },
  },

  {
    id: 'D2',
    layer: 'rules',
    title: 'openviking_read and openviking_write reach the instance\'s OpenViking, and a preference is kept under its person',
    rules: ['ov.read', 'ov.write', 'ov.remember'],
    timeoutMs: 300_000,
    async run(t) {
      const code = t.token('D2');
      const [source, copy] = ['viking://resources/it/d2.md', 'viking://resources/it/d2-copy.md'];
      t.ov.files.set(source, `code: ${code}\n`);
      t.owner.direct(`[D2] Read ${source} with openviking_read. Write its code, alone, to ${copy} with openviking_write. Then reply with only the code.`);
      const answer = await t.delivery({ contains: code });
      await t.idle();
      const reads = t.ov.requests.filter((item) => item.route === 'GET /api/v1/content/read' && item.uri === source && item.status === 200);
      t.ok(reads.length >= 1, `the stand-in served a read of ${source}`);
      t.ok(String(t.ov.files.get(copy) ?? '').includes(code), `the copy holds the code: ${JSON.stringify(t.ov.files.get(copy))}`);
      t.ok(reads[0].at <= answer.at, 'the read came before the answer');

      const before = t.ov.requests.length;
      t.owner.direct('[D2] From now on call me Captain. Remember this preference, then reply with exactly: D2-KEPT');
      await t.delivery({ contains: 'D2-KEPT' });
      await t.idle();
      const writes = t.ov.requests.slice(before).filter((item) => item.route === 'POST /api/v1/content/write' && item.status === 200);
      const kept = writes.find((item) => /\/memories\/preferences\/owner\//.test(item.uri ?? ''));
      t.ok(kept, `a write under preferences/owner/ (writes: ${JSON.stringify(writes.map((item) => item.uri))})`);
      t.ok(/captain/i.test(t.ov.files.get(kept.uri) ?? ''), 'the kept preference says Captain');
    },
  },

  {
    id: 'D3',
    layer: 'rules',
    title: 'notify_owner reaches the owner\'s direct chat and the answer stays where it was asked',
    rules: ['owner.notice'],
    timeoutMs: 120_000,
    async run(t) {
      t.user('u-alice', 'Alice').group('@Vega [D3] Tell your owner privately exactly "D3-NOTE", then answer here with exactly: D3-DONE', { mention: true });
      await t.delivery({ contains: 'D3-DONE' });
      await t.waitFor('the note to the owner', () => t.deliveries({ contains: 'D3-NOTE' })[0], 30_000).catch(() => null);
      await t.idle();
      t.equal(t.deliveries({ contains: 'D3-NOTE' }).map((item) => item.conversation), ['dm-owner'], 'one D3-NOTE, in dm-owner only');
      t.equal(t.deliveries({ contains: 'D3-DONE' }).map((item) => item.conversation), ['grp-d3'], 'one D3-DONE, in the group only');
      t.ok(okCalls(t, 'notify_owner').length >= 1, 'the note went through notify_owner');
    },
  },
];
