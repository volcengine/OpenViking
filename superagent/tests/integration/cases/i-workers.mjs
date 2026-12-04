// I. Background workers (CASES.md section 4): the second launch path of a
// runtime, one non-interactive run of the same CLI per task turn.

// What a worker may call: its task's tools and reads (agent/worker.md). A
// delivery, a decision, a timer or a memory write would be the worker
// speaking for itself instead of through the router.
const WORKER_MAY = /^(task_\w+|list_\w+|search_messages|get_message_media|get_time|read_\w+|openviking_(find|search|read|list))$/;

export default [
  {
    id: 'I1',
    title: 'a request handed to a task is done by a worker session with task tools only and relayed once',
    rules: ['worker.round-trip'],
    scheduler: 'workers',
    // capabilities.worker, or where the catalog has no such field the
    // product's worker list (CASES.md 7.1); run.mjs reads both from the product.
    requires: (runtime) => runtime.worker,
    timeoutMs: 480_000,
    async run(t) {
      const token = t.token('I1');
      t.owner.direct(`[I1] Hand this to a worker task. The task: create the file i1.txt containing ${token} in the task directory, read it back, and report its content.`);
      const created = await t.waitFor('task.created, or an answer without a task', () => t.activities({ kind: 'task.created' })[0]
        ?? (t.deliveries({ contains: token })[0] && 'answered'), 180_000);
      if (created === 'answered') t.blocked('the router answered by itself instead of creating a task');
      // The feed masks identifiers in metadata; the summary starts with the task id.
      const task = String(created.summary).split(' ')[0];
      const mine = (summary) => String(summary ?? '').startsWith(`${task} `);
      await t.activity({ kind: 'task.reported', summary: mine }, 420_000);
      await t.delivery({ conversation: 'dm-owner', contains: token }, 180_000);
      await t.idle();
      t.note('task', task);

      for (const kind of ['task.turn_started', 'task.turn_completed', 'task.reported']) {
        t.ok(t.activities({ kind, summary: mine }).length, `a ${kind} activity for ${task}`);
      }
      t.equal(t.deliveries({ contains: token }).map((item) => item.conversation), ['dm-owner'], 'exactly one message with the result, in dm-owner');
      const tools = t.logs('agent_tool').filter((line) => line.task === task).map((line) => line.tool);
      t.ok(tools.length, `the worker's tool calls carry ${task}`);
      t.equal(tools.filter((tool) => !WORKER_MAY.test(tool)), [], `the worker called only task and read tools: ${tools.join(', ')}`);
    },
  },
];
