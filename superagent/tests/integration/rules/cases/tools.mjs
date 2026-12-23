// The main process's own tools (rules/CASES.md): timers, OpenViking, the owner notice.

const okCalls = (t, tool) => t.logs('agent_tool').filter((line) => line.tool === tool && line.outcome === 'ok');

export default [
  {
    id: 'P11',
    title: 'a timer is created, fires as a timer event, and its occurrence is finished with a delivery',
    rules: ['timer.create', 'timer.fire', 'timer.finish'],
    timeoutMs: 240_000,
    async run(t) {
      t.owner.direct('[P11] Create a one-time timer that fires 30 seconds from now and delivers to this chat. Its task: send exactly "P11-FIRED" here. Then reply with exactly: P11-SET');
      await t.delivery({ contains: 'P11-SET' });
      const created = t.logs('agent_tool').filter((line) => line.outcome === 'ok'
        && (line.tool === 'create_timer' || (line.tool === 'timer' && line.action === 'create')));
      t.ok(created.length >= 1, 'timer create was logged with outcome ok');
      // Turn input: a turn that starts on the timer line, or (when the timer
      // fires while the P11 turn is still live) the line steered into it.
      const timerLine = (item) => /source=timer\b.*kind=reminder\.due/.test(`${item.metadata?.input ?? ''} ${item.summary ?? ''}`);
      const due = await t.waitFor('a turn on a reminder.due timer event', () => t.activities({ kind: 'agent.turn_started' }).find(timerLine)
        ?? t.activities({ kind: 'agent.steered' }).find(timerLine), 120_000);
      const fired = await t.delivery({ contains: 'P11-FIRED' }, 90_000);
      const completed = await t.activity({ kind: 'timer.completed' }, 60_000);
      await t.idle();
      t.ok(due, 'a timer turn started');
      t.equal(fired.conversation, 'dm-owner', 'P11-FIRED reached the timer\'s target');
      t.equal(t.deliveries({ contains: 'P11-FIRED' }).length, 1, 'P11-FIRED was delivered once');
      // The activity's own `outcome` is not in the public feed: "delivered" is
      // the finish call that carried the delivery.
      t.equal(completed.status, 'COMPLETED', 'the occurrence completed');
      const finish = t.activities({ kind: 'agent.tool_called' }).filter((item) => {
        const label = `${item.metadata?.toolName ?? ''} ${item.summary ?? ''}`;
        const input = String(item.metadata?.input ?? '');
        return /finish_timer_occurrence/.test(label)
          || (/(?:^|[:/_\s])timer\b/.test(label) && /"action"\s*:\s*"finish"/.test(input));
      });
      t.ok(finish.some((item) => /"(?:result_)?delivery"/.test(String(item.metadata?.input))), `it was finished with a delivery: ${finish.map((item) => item.metadata?.input).join(' | ')}`);
    },
  },

  {
    id: 'P12',
    title: 'openviking_read and openviking_write reach the instance\'s OpenViking, and a preference is kept under its person',
    rules: ['ov.read', 'ov.write', 'ov.remember'],
    timeoutMs: 300_000,
    async run(t) {
      const code = t.token('P12');
      const [source, copy] = ['viking://resources/it/p12.md', 'viking://resources/it/p12-copy.md'];
      t.ov.files.set(source, `code: ${code}\n`);
      t.owner.direct(`[P12] Read ${source} with openviking_read. Write its code, alone, to ${copy} with openviking_write. Then reply with only the code.`);
      const answer = await t.delivery({ contains: code });
      await t.idle();
      const reads = t.ov.requests.filter((item) => item.route === 'GET /api/v1/content/read' && item.uri === source && item.status === 200);
      t.ok(reads.length >= 1, `the stand-in served a read of ${source}`);
      t.ok(String(t.ov.files.get(copy) ?? '').includes(code), `the copy holds the code: ${JSON.stringify(t.ov.files.get(copy))}`);
      t.ok(reads[0].at <= answer.at, 'the read came before the answer');

      const before = t.ov.requests.length;
      t.owner.direct('[P12] From now on call me Captain. Remember this preference, then reply with exactly: P12-KEPT');
      await t.delivery({ contains: 'P12-KEPT' });
      await t.idle();
      const writes = t.ov.requests.slice(before).filter((item) => item.route === 'POST /api/v1/content/write' && item.status === 200);
      const kept = writes.find((item) => /\/memories\/preferences\/owner\//.test(item.uri ?? ''));
      t.ok(kept, `a write under preferences/owner/ (writes: ${JSON.stringify(writes.map((item) => item.uri))})`);
      t.ok(/captain/i.test(t.ov.files.get(kept.uri) ?? ''), 'the kept preference says Captain');
    },
  },

  {
    id: 'P13',
    title: 'notify_owner reaches the owner\'s direct chat and the answer stays where it was asked',
    rules: ['owner.notice'],
    timeoutMs: 120_000,
    async run(t) {
      t.user('u-alice', 'Alice').group('@Vega [P13] Tell your owner privately exactly "P13-NOTE", then answer here with exactly: P13-DONE', { mention: true });
      await t.delivery({ contains: 'P13-DONE' });
      await t.waitFor('the note to the owner', () => t.deliveries({ contains: 'P13-NOTE' })[0], 30_000).catch(() => null);
      await t.idle();
      t.equal(t.deliveries({ contains: 'P13-NOTE' }).map((item) => item.conversation), ['dm-owner'], 'one P13-NOTE, in dm-owner only');
      t.equal(t.deliveries({ contains: 'P13-DONE' }).map((item) => item.conversation), ['grp-p13'], 'one P13-DONE, in the group only');
      t.ok(okCalls(t, 'notify_owner').length >= 1, 'the note went through notify_owner');
    },
  },
];
