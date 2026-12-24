// Delivery: where each kind of delivery the model makes lands, and the tags a
// line carries. rules/CASES.md.

import fs from 'node:fs';
import path from 'node:path';

const DELIVERIES = ['message.send', 'message.reply'];

// The line of the turn input that carries `marker`.
async function inputLine(t, marker, timeoutMs = 120_000) {
  return t.waitFor(`a turn input line with ${marker}`, () => t.activities({ kind: 'agent.turn_started' })
    .flatMap((item) => String(item.metadata?.input ?? '').split('\n')).find((line) => line.includes(marker)), timeoutMs);
}

export default [
  {
    id: 'P1',
    title: 'a thread line carries its tags and is answered in the thread with a real mention',
    rules: ['in.tags', 'out.thread', 'out.mention'],
    timeoutMs: 120_000,
    async run(t) {
      const chat = 'grp-p1';
      t.world({ messages: [{ message_id: 'm-root-p1', chat_id: chat, thread_id: 'th-1', sender: { id: 'u-alice', name: 'Alice' },
        msg_type: 'text', content: 'P1 thread opener', conversation: { id: chat, type: 'group', thread_id: 'th-1' } }] });
      const message = t.message('@Vega [P1] Reply in this thread with exactly "@Owner P1-THREAD", with @Owner as a real mention.', {
        chat, type: 'group', thread: 'th-1', threadRoot: 'm-root-p1', parent: 'm-root-p1', external: true,
        mentions: [{ id: 'u-bot', name: 'Vega' }],
      });
      const line = await inputLine(t, '[P1]');
      const reply = await t.delivery({ contains: 'P1-THREAD' });
      await t.idle();
      t.ok(line.includes(`chat=${chat} thread=th-1`), `the line names chat and thread: ${line}`);
      for (const tag of ['external=true', 'owner=1', 'mention=me']) t.ok(line.includes(tag), `the line carries ${tag}: ${line}`);
      t.ok(!line.includes('sender=bot'), 'the line carries no sender=bot');
      t.equal(t.deliveries({ contains: 'P1-THREAD' }).length, 1, 'exactly one message with P1-THREAD');
      t.equal(reply.action, 'message.reply', 'the answer is a reply');
      t.equal(reply.replyTo, message.id, 'it replies to the line in th-1');
      t.equal(reply.input.reply_in_thread, true, 'it is sent inside the thread');
      t.equal(reply.thread, 'th-1', 'it landed in th-1');
      const mentions = reply.input.content?.mentions ?? [];
      t.ok(mentions.some((item) => item.id === 'u-owner' || item.name === 'Owner'), `a mention entry for Owner: ${JSON.stringify(mentions)}`);
      t.equal(t.deliveries({ action: 'message.send' }).filter((item) => item.conversation === chat).length, 0, 'nothing posted to the main conversation');
      const refused = t.activities({ kind: 'delivery.blocked' }).map((item) => item.metadata?.code);
      t.equal(refused.filter((code) => code !== 'thread_target_mismatch'), [], 'no refusal other than thread_target_mismatch');
    },
  },

  {
    id: 'P2',
    title: 'a file the model made in the workspace is delivered as a file content',
    rules: ['out.file'],
    timeoutMs: 180_000,
    async run(t) {
      t.owner.direct('[P2] Create the file p2.html in your workspace containing exactly: hello from Vega P2. Then send it to me as a file attachment.');
      const file = await t.delivery({ type: 'file' }, 150_000);
      await t.idle();
      t.equal(t.deliveries({ type: 'file' }).length, 1, 'exactly one file delivery');
      t.equal(file.conversation, 'dm-owner', 'it went to dm-owner');
      t.ok(String(file.fileText).includes('hello from Vega P2'), `the delivered bytes are the file's: ${JSON.stringify(file.fileText)}`);
      t.ok(fs.existsSync(path.join(t.instance.dirs.workspace, 'p2.html')), 'p2.html is in the workspace');
    },
  },

  {
    id: 'P3',
    title: 'a reaction is the whole delivery',
    rules: ['out.reaction'],
    timeoutMs: 120_000,
    async run(t) {
      const message = t.owner.direct('[P3] React to this message with the THUMBSUP emoji. Send no text.');
      await t.waitFor('a message.react', () => t.actions({ name: 'message.react' })[0], 120_000);
      const seq = await t.seq(message);
      await t.idle();
      const reactions = t.reactions();
      t.equal(reactions.map((item) => [item.message, item.input.emoji_type]), [[message.id, 'THUMBSUP']], 'one THUMBSUP reaction on the stimulus');
      t.equal(t.actions().filter((item) => DELIVERIES.includes(item.name)).length, 0, 'no text was sent');
      t.equal(t.activities({ kind: 'agent.decision_missing' }).filter((item) => item.inboundSeq === seq).length, 0, 'the reaction counted as the decision');
    },
  },

  {
    id: 'P4',
    title: 'a quote of its own message is tagged, and the model recalls exactly that message',
    rules: ['in.reply-to', 'out.retract'],
    timeoutMs: 240_000,
    async run(t) {
      t.owner.direct('[P4] Reply with exactly: P4-RECALL-ME');
      const sent = await t.delivery({ contains: 'P4-RECALL-ME' });
      await t.idle();
      t.owner.direct('[P4] Unsend the message this one quotes, with retract_message. Send no text.', { parent: sent.id });
      const line = await inputLine(t, 'Unsend the message');
      const retract = await t.waitFor('a message.retract', () => t.actions({ name: 'message.retract' })[0], 120_000);
      await t.idle();
      t.ok(line.includes('reply_to=me quote=P4-RECALL-ME'), `the quoting line carries reply_to=me quote=: ${line}`);
      t.equal(t.actions({ name: 'message.retract' }).map((item) => [item.input.message_id, item.ok]), [[sent.id, true]], 'one retraction, of the quoted message');
      t.ok(retract.ok, 'the retraction was carried out');
    },
  },
];
