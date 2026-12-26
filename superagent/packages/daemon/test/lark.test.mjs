// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LarkClient, SUBSCRIBED_EVENT_TYPES, renderMentions } from '../src/lark.mjs';
import { ProcessRegistry, sanitizeNonArkChildEnv } from '../src/process-utils.mjs';
import { LARK_VIDEO_PREP_MS, LARK_VIDEO_STEP_TIMEOUT_MS, unsendableVideoError } from '../src/lark-video.mjs';
import { LARK_AUDIO_PREP_MS, LARK_AUDIO_CONVERT_TIMEOUT_MS, isLarkAudio, needsOpusConversion, probeVoiceDurationMs } from '../src/lark-audio.mjs';
import { ConnectorProcess } from '../src/connectors/process.mjs';
import { normalizeLarkEvent } from '../src/connectors/lark-events.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { formatInboundLine } from '../src/runtime-input.mjs';
import { LarkSenderNames } from '../src/lark-sender-names.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

it('normalizes Lark event times before comparing message versions or filtering by age', () => {
  const ms = 1_796_201_234_567;
  const us = String(ms * 1000 + 987);
  const message = { type: 'im.message.receive_v1', message_id: 'om_message123456', chat_id: 'oc_chat123456',
    message_type: 'text', chat_type: 'group', sender_id: 'ou_user123456', content: 'hello', create_time: us };
  const event = normalizeLarkEvent({ ...message, update_time: String(ms + 1) });
  assert.equal(event.occurred_at, ms);
  assert.equal(event.data.message_updated_at, ms + 1);
  assert.equal(normalizeLarkEvent({ ...message, create_time: ms, update_time: us }).data.message_updated_at, undefined);

  const target = { message_id: message.message_id, event_id: 'evt-1' };
  assert.equal(normalizeLarkEvent({ ...target, type: 'im.message.recalled_v1', recall_time: us }).occurred_at, ms);
  assert.equal(normalizeLarkEvent({ ...target, type: 'im.message.reaction.created_v1', action_time: us,
    user_id: { open_id: message.sender_id }, reaction_type: { emoji_type: 'LIKE' } }).occurred_at, ms);
});

it('looks up changed Lark text with the unformatted millisecond timestamp', async () => {
  const body = { content: JSON.stringify({ text: 'Updated line\nSecond line' }) };
  const item = { message_id: 'om_edited', chat_id: 'oc_1', updated: true, update_time: '1796201234567',
    msg_type: 'text', body, mentions: [{ key: '@_user_1', id: { open_id: 'ou_123' }, name: 'Alice' }] };
  const client = new LarkClient({ profile: 'test', larkCliBin: '/fake/lark-cli', projectDir: '/tmp' }, {
    async run(_command, args) {
      assert.deepEqual(args, ['--profile', 'test', 'api', 'GET', '/open-apis/im/v1/messages/mget', '--as', 'bot',
        '--params', '{"message_ids":["om_edited","om_deleted"]}', '--format', 'json']);
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { items: [
        item, { ...item, message_id: 'om_deleted', deleted: true },
      ] } }), stderr: '' };
    },
  }, quietLogger);
  assert.deepEqual(await client.getMessageVersions({ message_ids: ['om_edited', 'om_deleted'] }), [{
    id: 'om_edited', chatId: 'oc_1', updatedAt: 1796201234567, text: 'Updated line\nSecond line',
    mentions: [{ key: '@_user_1', id: 'ou_123', name: 'Alice' }],
  }]);
  item.update_time = '1796201234567987';
  const [edited] = await client.getMessageVersions({ message_ids: ['om_edited', 'om_deleted'] });
  assert.equal(edited.updatedAt, 1796201234567);
});

it('reads the senders of messages by name as the bot, in a chat of any size', async () => {
  const client = new LarkClient({ profile: 'test', larkCliBin: '/fake/lark-cli', projectDir: '/tmp' }, {
    async run(_command, args) {
      assert.deepEqual(args, ['--profile', 'test', 'api', 'GET', '/open-apis/im/v1/messages/mget', '--as', 'bot',
        '--params', '{"message_ids":["om_a","om_b","om_c"],"with_sender_name":true}', '--format', 'json']);
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { items: [
        { message_id: 'om_a', sender: { id: 'ou_a', id_type: 'open_id', sender_type: 'user', sender_name: ' 张\n三 ' } },
        { message_id: 'om_b', sender: { id: 'ou_b', id_type: 'open_id', sender_type: 'user', sender_name: '' } },
      ] } }), stderr: '' };
    },
  }, quietLogger);
  assert.deepEqual(await client.messageSenderNames(['om_a', 'om_b', 'om_c']), new Map([['om_a', '张 三']]));
});

describe('Lark sender names', () => {
  const line = (messageId, chatId, senderId) => normalizeLarkEvent({
    header: { event_id: `evt-${messageId}`, event_type: 'im.message.receive_v1' },
    event: { sender: { sender_id: { open_id: senderId }, sender_type: 'user' }, message: {
      message_id: messageId, chat_id: chatId, chat_type: 'group', message_type: 'text', content: JSON.stringify({ text: 'hi' }),
    } },
  });
  const recall = (messageId) => normalizeLarkEvent({
    header: { event_id: `evt-recall-${messageId}`, event_type: 'im.message.recalled_v1' },
    event: { message_id: messageId, chat_id: 'oc_a', recall_time: String(Date.now()), recall_type: 'message_owner' },
  });
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  function setup(options = {}) {
    const reads = [];
    const written = [];
    const names = new LarkSenderNames({
      read: (ids) => new Promise((resolve, reject) => reads.push({ ids, resolve, reject })),
      write: (envelope) => written.push(envelope),
      logger: quietLogger,
      ...options,
    });
    const seen = () => written.map((envelope) => (envelope.kind === 'message.created'
      ? [envelope.message.id, envelope.actor.name ?? null] : [`recall:${envelope.subject.id}`, null]));
    return { names, reads, seen };
  }

  it('carries only confirmed group visibility through normalization, sharing chat lookups with name resolution', async () => {
    for (const external of [true, false, undefined, 'false']) {
      const client = new LarkClient({}, {}, quietLogger);
      let calls = 0;
      client.im = async () => {
        calls++;
        return { name: 'Project', external };
      };
      const lines = [];
      const { names } = setup({
        readChat: (id) => client.chatInfo(id), read: async () => new Map(),
        write: (event) => lines.push(formatInboundLine(normalizeEvent(event))),
      });
      names.emit(line('om_a1', 'oc_a', 'ou_1'));
      names.emit(line('om_a2', 'oc_a', 'ou_1'));
      assert.equal(await client.getChatName('oc_a'), 'Project');
      await tick();
      assert.equal(calls, 1);
      assert.equal(lines.length, 2);
      for (const text of lines) {
        if (typeof external === 'boolean') assert.ok(text.includes(` external=${external} `));
        else assert.doesNotMatch(text, / external=/);
      }
    }
  });

  it('caches confirmed group lookups for five minutes but retries failures after 30 seconds', async (t) => {
    let now = 0;
    t.mock.method(Date, 'now', () => now);
    const client = new LarkClient({}, {}, quietLogger);
    let calls = 0;
    client.im = async () => {
      if (++calls === 2) throw new Error('unavailable');
      return { external: calls > 1 };
    };
    assert.equal((await client.chatInfo('oc_a')).external, false);
    now = 299_999;
    assert.equal((await client.chatInfo('oc_a')).external, false);
    now++;
    await assert.rejects(client.chatInfo('oc_a'), /unavailable/);
    now += 30_000;
    assert.equal((await client.chatInfo('oc_a')).external, true);
    assert.equal(calls, 3);
  });

  it('keeps group messages ordered on chat lookup failures and skips direct chats', async () => {
    const written = [];
    const lookups = [];
    const { names } = setup({
      readChat: async (id) => {
        lookups.push(id);
        if (id === 'oc_a') throw new Error('denied');
        return new Promise(() => {});
      },
      waitMs: 5, read: async () => new Map(), write: (event) => written.push(event),
    });
    names.emit(line('om_a1', 'oc_a', 'ou_1'));
    names.emit(line('om_a2', 'oc_a', 'ou_1'));
    names.emit(line('om_b1', 'oc_b', 'ou_1'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(written.map((event) => event.message.id), ['om_a1', 'om_a2', 'om_b1']);
    const direct = line('om_dm', 'oc_dm', 'ou_1');
    direct.conversation.type = 'p2p';
    names.emit(direct);
    await names.drain();
    assert.equal(written.at(-1).message.id, 'om_dm');
    assert.ok(!lookups.includes('oc_dm'));
    assert.ok(written.every((event) => event.conversation.external === undefined));
  });

  it('names a sender before the line goes out, reading each person once and holding only their own chat', async () => {
    const { names, reads, seen } = setup();
    names.emit(line('om_a1_000000', 'oc_a', 'ou_wang_0000001'));
    names.emit(line('om_a2_000000', 'oc_a', 'ou_wang_0000001'));
    names.emit(line('om_b1_000000', 'oc_b', 'ou_zoe_00000001'));
    assert.deepEqual(seen(), []);
    await tick();
    // One read for both people; a person's second line is not read again.
    assert.deepEqual(reads.map((read) => read.ids), [['om_a1_000000', 'om_b1_000000']]);
    reads[0].resolve(new Map([['om_a1_000000', '王五'], ['om_b1_000000', 'Zoe']]));
    await tick();
    assert.deepEqual(seen().filter(([id]) => id.startsWith('om_a')), [['om_a1_000000', '王五'], ['om_a2_000000', '王五']]);
    assert.deepEqual(seen().filter(([id]) => id.startsWith('om_b')), [['om_b1_000000', 'Zoe']]);
    // A person already named goes out at once.
    names.emit(line('om_a3_000000', 'oc_a', 'ou_wang_0000001'));
    assert.deepEqual(seen().at(-1), ['om_a3_000000', '王五']);
    // A new person holds their chat only: a known person waits behind them
    // there and goes out at once elsewhere.
    names.emit(line('om_a4_000000', 'oc_a', 'ou_new_00000001'));
    names.emit(line('om_a5_000000', 'oc_a', 'ou_zoe_00000001'));
    names.emit(line('om_b2_000000', 'oc_b', 'ou_zoe_00000001'));
    assert.deepEqual(seen().at(-1), ['om_b2_000000', 'Zoe']);
    await tick();
    assert.deepEqual(reads.map((read) => read.ids).at(-1), ['om_a4_000000']);
    // Lark gave no name: the line goes out without one.
    reads[1].resolve(new Map());
    await tick();
    assert.deepEqual(seen().slice(-2), [['om_a4_000000', null], ['om_a5_000000', 'Zoe']]);
    assert.equal(reads.length, 2);
  });

  it('sends a line unnamed when the read is slow or fails, and reads nobody for a while after a failure', async () => {
    let nowMs = 1_000_000;
    const { names, reads, seen } = setup({ waitMs: 20, now: () => nowMs });
    names.emit(line('om_s1_000000', 'oc_a', 'ou_slow_0000001'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(seen(), [['om_s1_000000', null]]);
    // The late answer still names the person's next line.
    reads[0].resolve(new Map([['om_s1_000000', 'Slow']]));
    await tick();
    names.emit(line('om_s2_000000', 'oc_a', 'ou_slow_0000001'));
    assert.deepEqual(seen().at(-1), ['om_s2_000000', 'Slow']);
    names.emit(line('om_f1_000000', 'oc_a', 'ou_fail_0000001'));
    await tick();
    reads[1].reject(new Error('lark-cli read sender names failed: permission denied'));
    await tick();
    assert.deepEqual(seen().at(-1), ['om_f1_000000', null]);
    names.emit(line('om_f2_000000', 'oc_b', 'ou_other_000001'));
    assert.deepEqual(seen().at(-1), ['om_f2_000000', null]);
    await tick();
    assert.equal(reads.length, 2);
    nowMs += 61_000;
    names.emit(line('om_f3_000000', 'oc_b', 'ou_other_000001'));
    await tick();
    assert.equal(reads.length, 3);
  });

  it('holds a recall behind the line it recalls, and drain() sends every waiting line at once', async () => {
    const { names, reads, seen } = setup();
    names.emit(line('om_r1_000000', 'oc_a', 'ou_wait_0000001'));
    names.emit(recall('om_r1_000000'));
    names.emit(recall('om_elsewhere0'));
    assert.deepEqual(seen(), [['recall:om_elsewhere0', null]]);
    await names.drain();
    assert.deepEqual(seen(), [['recall:om_elsewhere0', null], ['om_r1_000000', null], ['recall:om_r1_000000', null]]);
    // The read goes on: its answer names the person's next line.
    await tick();
    reads[0].resolve(new Map([['om_r1_000000', 'Late']]));
    await tick();
    names.emit(line('om_r2_000000', 'oc_a', 'ou_wait_0000001'));
    assert.deepEqual(seen().at(-1), ['om_r2_000000', 'Late']);
  });
});

// A minimal Ogg Opus file: the Opus identification header alone on the first
// page (RFC 7845) and a granule position on the last one, which is where Lark
// reads a voice message's length.
function voiceFile(directory, name, seconds) {
  const file = path.join(directory, name);
  const head = Buffer.alloc(28 + 19);
  head.write('OggS', 0, 'latin1');
  head[5] = 2; // beginning of stream
  head[26] = 1; // one segment, 19 bytes long: the identification header
  head[27] = 19;
  head.write('OpusHead', 28, 'latin1');
  const last = Buffer.alloc(20);
  last.write('OggS', 0, 'latin1');
  last.writeBigUInt64LE(BigInt(Math.round(seconds * 48_000)), 6);
  fs.writeFileSync(file, Buffer.concat([head, last]));
  return file;
}

// An Ogg stream whose first packet is Vorbis, with the word OpusHead in a later
// page: the name inside the stream does not make it Opus.
function vorbisFile(directory, name) {
  const head = Buffer.alloc(28 + 19);
  head.write('OggS', 0, 'latin1');
  head[26] = 1;
  head[27] = 19;
  head.write('\x01vorbis', 28, 'latin1');
  const comment = Buffer.alloc(27 + 1 + 31);
  comment.write('OggS', 0, 'latin1');
  comment[26] = 1;
  comment[27] = 31;
  comment.write('OpusHead in a comment, not a codec', 28, 'latin1');
  const last = Buffer.alloc(20);
  last.write('OggS', 0, 'latin1');
  last.writeBigUInt64LE(48_000n, 6);
  const file = path.join(directory, name);
  fs.writeFileSync(file, Buffer.concat([head, comment, last]));
  return file;
}

it('updates an answered card using bot message patch without callback credentials', async () => {
  const calls = [];
  const client = new LarkClient({ profile: 'test-profile', larkCliBin: '/fake/lark-cli',
    projectDir: '/tmp', sendTimeoutMs: 5000 }, {
    async run(command, args, options) {
      calls.push({ command, args, options });
      return { code: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' };
    },
  }, quietLogger);
  const card = { elements: [{ tag: 'div', text: { tag: 'plain_text', content: '已选择：继续' } }] };
  await client.updateCard('om_answered123456', card);
  assert.deepEqual(calls[0].args, ['--profile', 'test-profile', 'im', 'messages', 'patch', '--as', 'bot',
    '--message-id', 'om_answered123456', '--data', JSON.stringify({ content: JSON.stringify(card) }), '--format', 'json']);
  assert.equal(calls[0].options.timeoutMs, 5000);
  client.config.dryRun = true;
  assert.equal((await client.updateCard('om_answered123456', card)).dryRun, true);
  assert.equal(calls.length, 1);
});

it('gives a Lark video send its cover extraction time on top of the send timeout', () => {
  const lark = new ConnectorProcess('lark', { sendTimeoutMs: 5000 }, null, quietLogger);
  Object.assign(lark, { child: {}, checked: true, request: (_operation, _payload, timeoutMs) => timeoutMs });
  const budget = (name) => lark.invoke('message.send', { content: { type: 'file', path: `/frozen/${name}`, name } });
  assert.equal(budget('demo.mp4'), 5000 + LARK_VIDEO_PREP_MS + 1000);
  assert.equal(budget('demo.mov'), 5000 + LARK_VIDEO_PREP_MS + 1000);
  assert.equal(budget('report.pdf'), 5000);
});

it('gives only a voice send that has to be converted its ffmpeg time', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
  voiceFile(tempDir, 'reply.opus', 13);
  voiceFile(tempDir, 'reply.ogg', 13);
  fs.writeFileSync(path.join(tempDir, 'raw.opus'), 'OpusHead without an Ogg page');
  const lark = new ConnectorProcess('lark', { sendTimeoutMs: 5000 }, null, quietLogger);
  Object.assign(lark, { child: {}, checked: true, request: (_operation, _payload, timeoutMs) => timeoutMs });
  const budget = (name) => lark.invoke('message.send', { content: { type: 'file', path: path.join(tempDir, name), name } });
  assert.equal(budget('reply.opus'), 5000, 'Ogg Opus goes out as it is');
  assert.equal(budget('reply.ogg'), 5000);
  assert.equal(budget('raw.opus'), 5000 + LARK_AUDIO_PREP_MS + 1000, 'a bare Opus stream is converted');
  assert.equal(budget('reply.mp3'), 5000 + LARK_AUDIO_PREP_MS + 1000);
  assert.equal(budget('notes.txt'), 5000);
  // With the exact length the upload is its own CLI call, before the send.
  const exact = new ConnectorProcess('lark', { sendTimeoutMs: 5000, larkVoiceExactDuration: true }, null, quietLogger);
  Object.assign(exact, { child: {}, checked: true, request: (_operation, _payload, timeoutMs) => timeoutMs });
  const exactBudget = (name) => exact.invoke('message.send',
    { content: { type: 'file', path: path.join(tempDir, name), name } });
  assert.equal(exactBudget('reply.opus'), 5000 + 6000, 'one more CLI timeout');
  assert.equal(exactBudget('reply.mp3'), 5000 + 6000 + LARK_AUDIO_PREP_MS + 1000);
  assert.equal(exactBudget('notes.txt'), 5000);
  // With the file fallback a failed conversion still uploads and attaches: two
  // CLI calls on top of the conversion, not one.
  const fallback = new ConnectorProcess('lark', { sendTimeoutMs: 5000, larkVoiceFileFallback: true }, null, quietLogger);
  Object.assign(fallback, { child: {}, checked: true, request: (_operation, _payload, timeoutMs) => timeoutMs });
  const fallbackBudget = (name) => fallback.invoke('message.send',
    { content: { type: 'file', path: path.join(tempDir, name), name } });
  assert.equal(fallbackBudget('reply.opus'), 5000, 'Ogg Opus is one CLI call either way');
  assert.equal(fallbackBudget('reply.mp3'), 5000 + LARK_AUDIO_PREP_MS + 1000 + 6000,
    'conversion, then upload and send when it fails');
  assert.equal(fallbackBudget('notes.txt'), 5000);
});

it('reads a voice message length from the Ogg Opus granule and nothing else', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
  assert.equal(probeVoiceDurationMs(voiceFile(tempDir, 'reply.opus', 13)), 13_000);
  // The extension does not matter to the probe; a .oga is still converted,
  // because lark-cli --audio accepts only .opus and .ogg.
  assert.equal(probeVoiceDurationMs(voiceFile(tempDir, 'reply.oga', 13)), 13_000);
  fs.writeFileSync(path.join(tempDir, 'raw.opus'), 'OpusHead in a bare stream');
  assert.equal(probeVoiceDurationMs(path.join(tempDir, 'raw.opus')), null);
  assert.equal(probeVoiceDurationMs(vorbisFile(tempDir, 'vorbis.ogg')), null,
    'a Vorbis first packet is not Opus, whatever a later page says');
  assert.equal(probeVoiceDurationMs(path.join(tempDir, 'missing.opus')), null);
});

describe('Lark IM operations', () => {
  function client(respond = () => ({})) {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args, options) {
        calls.push({ args, options });
        const data = respond(args, options);
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
      },
    }, quietLogger);
    return { lark, calls, tempDir };
  }

  it('recognizes only an explicit reaction permission rejection, never a timeout or a rate limit', async t => {
    const { lark, tempDir } = client();
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    for (const code of [99991672, 429, 'ETIMEDOUT', 230011]) {
      lark.registry.run = async () => ({ code: 1, stdout: '', stderr: JSON.stringify({ ok: false, error: { code } }) });
      await assert.rejects(lark.reactMessage({ message_id: 'om_target1234567', emoji_type: 'OnIt' }),
        error => (error.code === 'reaction_rejected') === (code === 99991672));
    }
  });

  it('reads large message pages before clipping content and distinguishes overflow from malformed JSON', async () => {
    const registry = new ProcessRegistry(quietLogger);
    // Generate the page in a real child so the normal stdout buffer is exercised.
    const script = `
      const size = Number(process.argv[1]);
      const page = JSON.stringify({ ok: true, data: {
        items: [{ message_id: 'om_large12345678', content: '文'.repeat(4_100) }], has_more: true, page_token: 'next',
      } });
      process.stdout.write(size ? page.padEnd(size) : '{bad');
    `;
    let size = 200_001;
    const lark = new LarkClient({ projectDir: process.cwd(), sendTimeoutMs: 10_000 }, {
      run: (_bin, _args, options) => registry.run(process.execPath, ['-e', script, String(size)], options),
    }, quietLogger);
    const chat = () => lark.listChatMessages({ chat_id: 'oc_large12345678' });
    const thread = await lark.listThreadMessages({ thread_id: 'omt_large12345678' });
    assert.equal(thread.next_cursor, 'next');
    assert.equal((await lark.searchMessages({ query: 'text' })).messages.length, 1);
    size = 4_000_000;
    const page = await chat();
    assert.equal(page.messages[0].content, '文'.repeat(4_000));
    assert.equal(page.next_cursor, 'next');
    size++;
    await assert.rejects(chat(), /exceeded.*smaller limit/);
    size = 0;
    await assert.rejects(chat(), /returned invalid JSON/);
  });

  it('sends shared text bodies natively with mentions, threads and the existing whitespace trimming', async () => {
    const { lark, calls } = client(() => ({ message_id: 'om_sent123456789' }));
    await lark.replyMessage({ message_id: 'om_target1234567', reply_in_thread: true, idempotency_key: 'native-mention',
      content: { type: 'markdown', text: '\n  @Alice 收到。[思考]\n下一行  \n',
        mentions: [{ id: 'ou_alice12345678', name: 'Alice' }, { id: 'ou_bob1234567890' }] } });
    const { args } = calls[0];
    assert.equal(args[args.indexOf('--text') + 1], '<at user_id="ou_bob1234567890"></at> <at user_id="ou_alice12345678"></at> 收到。[思考]\n下一行');
    assert.ok(args.includes('--reply-in-thread'));
    assert.ok(!args.includes('--markdown'));
  });

  it('sends and replies with the fixed bot profile and the Core idempotency key', async () => {
    const { lark, calls } = client(() => ({ message_id: 'om_sent123456789' }));
    const sent = await lark.sendMessage({ chat_id: 'oc_chat12345678', content: { type: 'markdown', text: 'hi' }, idempotency_key: 'ld_key' });
    assert.deepEqual(sent, { message_id: 'om_sent123456789' });
    assert.deepEqual(calls[0].args, ['--profile', 'bot-profile', 'im', '+messages-send', '--as', 'bot',
      '--chat-id', 'oc_chat12345678', '--text', 'hi', '--idempotency-key', 'ld_key', '--format', 'json']);
    await lark.replyMessage({ message_id: 'om_target1234567', reply_in_thread: true,
      content: { type: 'file_key', key: 'file_existing123' }, idempotency_key: 'ld_key2' });
    assert.deepEqual(calls[1].args.slice(3), ['+messages-reply', '--as', 'bot', '--message-id', 'om_target1234567',
      '--reply-in-thread', '--file', 'file_existing123', '--idempotency-key', 'ld_key2', '--format', 'json']);
  });

  it('sends a sticker through the message API with the idempotency key as uuid', async () => {
    const { lark, calls } = client(() => ({ message_id: 'om_sent123456789' }));
    const sticker = { type: 'sticker', key: 'v2_sticker12345678' };
    assert.deepEqual(await lark.sendMessage({ chat_id: 'oc_chat12345678', content: sticker, idempotency_key: 'k1' }),
      { message_id: 'om_sent123456789' });
    await lark.sendMessage({ user_id: 'ou_owner12345678', content: sticker, idempotency_key: 'k2' });
    await lark.replyMessage({ message_id: 'om_target1234567', content: sticker, idempotency_key: 'k3' });
    await lark.replyMessage({ message_id: 'om_target1234567', content: sticker, idempotency_key: 'k4', reply_in_thread: true });
    const content = JSON.stringify({ file_key: 'v2_sticker12345678' });
    assert.deepEqual(calls.map(({ args }) => args.slice(2)), [
      ['api', 'POST', '/open-apis/im/v1/messages', '--as', 'bot', '--params', JSON.stringify({ receive_id_type: 'chat_id' }),
        '--data', JSON.stringify({ receive_id: 'oc_chat12345678', msg_type: 'sticker', content, uuid: 'k1' }), '--format', 'json'],
      ['api', 'POST', '/open-apis/im/v1/messages', '--as', 'bot', '--params', JSON.stringify({ receive_id_type: 'open_id' }),
        '--data', JSON.stringify({ receive_id: 'ou_owner12345678', msg_type: 'sticker', content, uuid: 'k2' }), '--format', 'json'],
      ['api', 'POST', '/open-apis/im/v1/messages/om_target1234567/reply', '--as', 'bot',
        '--data', JSON.stringify({ msg_type: 'sticker', content, uuid: 'k3', reply_in_thread: false }), '--format', 'json'],
      ['api', 'POST', '/open-apis/im/v1/messages/om_target1234567/reply', '--as', 'bot',
        '--data', JSON.stringify({ msg_type: 'sticker', content, uuid: 'k4', reply_in_thread: true }), '--format', 'json'],
    ]);
  });

  it('uploads a frozen file from its own directory and sends images as images', async () => {
    const { lark, calls, tempDir } = client(() => ({ message_id: 'om_sent123456789' }));
    for (const name of ['chart.png', 'report.pdf']) {
      await lark.sendMessage({ chat_id: 'oc_chat12345678', content: { type: 'file', path: path.join(tempDir, name), name }, idempotency_key: 'k' });
    }
    assert.deepEqual(calls.map(({ args, options }) => [args[args.indexOf('--chat-id') + 2], args[args.indexOf('--chat-id') + 3], options.cwd]), [
      ['--image', './chart.png', tempDir], ['--file', './report.pdf', tempDir],
    ]);
  });

  for (const name of ['reply.mp4', 'reply.opus']) {
    it(`preserves the withdrawn target error without media advice for ${name}`, async (t) => {
      const rejection = Object.assign(new Error('The original message was withdrawn.'), { code: 'message_recalled' });
      const { lark, tempDir } = client(args => {
        if (args.includes('+messages-reply')) throw rejection;
      });
      t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
      if (name.endsWith('.opus')) voiceFile(tempDir, name, 3);
      await assert.rejects(lark.replyMessage({
        message_id: 'om_target1234567', idempotency_key: 'reply',
        content: { type: 'file', path: path.join(tempDir, name), name },
      }), { code: 'message_recalled', message: 'The original message was withdrawn.' });
    });
  }

  it('sends .mp4/.mov as playable media with an ffmpeg cover from cwd-relative paths', async () => {
    const { lark, calls, tempDir } = client((args) => {
      if (args.includes('-frames:v')) fs.writeFileSync(args.at(-1), 'jpeg');
      return { message_id: 'om_video12345678' };
    });
    const sent = await lark.replyMessage({ message_id: 'om_target1234567', reply_in_thread: true,
      content: { type: 'file', path: path.join(tempDir, 'demo.MOV'), name: 'demo.MOV' }, idempotency_key: 'kv' });
    assert.deepEqual(sent, { message_id: 'om_video12345678' });
    const ffmpeg = calls.find(({ args }) => args.includes('-frames:v'));
    assert.deepEqual(ffmpeg.args.slice(0, 2), ['-y', '-ss']);
    assert.ok(ffmpeg.options.timeoutMs <= LARK_VIDEO_STEP_TIMEOUT_MS);
    const send = calls.at(-1);
    assert.equal(send.options.cwd, tempDir);
    assert.ok(send.args.includes('--reply-in-thread'));
    assert.equal(send.args[send.args.indexOf('--video') + 1], './demo.MOV');
    assert.match(send.args[send.args.indexOf('--video-cover') + 1], /^\.\/\.video-[^/]+\/cover\.jpg$/);
    assert.ok(!send.args.includes('--file'));
    assert.equal(send.args[send.args.indexOf('--idempotency-key') + 1], 'kv');
    assert.deepEqual(fs.readdirSync(tempDir), [], 'temporary cover is removed');
  });

  it('sends a video with a placeholder cover when ffmpeg is missing or fails', async () => {
    const warnings = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const calls = [];
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args, options) {
        if (command === 'ffprobe' || command === 'ffmpeg') throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' });
        const cover = args[args.indexOf('--video-cover') + 1];
        calls.push({ args, cover: fs.readFileSync(path.join(options.cwd, cover)) });
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_video12345678' } }), stderr: '' };
      },
    }, { ...quietLogger, warn: (event, fields) => warnings.push({ event, fields }) });
    const sent = await lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'demo.mp4'), name: 'demo.mp4' }, idempotency_key: 'kp' });
    assert.equal(sent.message_id, 'om_video12345678');
    assert.match(calls[0].args[calls[0].args.indexOf('--video-cover') + 1], /^\.\/\.video-[^/]+\/cover\.png$/);
    assert.deepEqual([...calls[0].cover.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'a PNG cover');
    assert.deepEqual(warnings.map(({ event, fields }) => [event, fields.error]),
      [['lark_video_cover_placeholder', 'spawn ffmpeg ENOENT']]);
    assert.deepEqual(fs.readdirSync(tempDir), []);
  });

  it('reports the ffmpeg error line when a frame cannot be read', async () => {
    const warnings = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command) {
        if (command === 'ffprobe') return { code: 0, timedOut: false, stdout: '0.2\n', stderr: '' };
        if (command === 'ffmpeg') return { code: 1, timedOut: false, stdout: '', stderr: 'ffmpeg version x\nclip.mp4: Invalid data found when processing input\n' };
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_video12345678' } }), stderr: '' };
      },
    }, { ...quietLogger, warn: (event, fields) => warnings.push(fields.error) });
    await lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'clip.mp4'), name: 'clip.mp4' }, idempotency_key: 'ke' });
    assert.deepEqual(warnings, ['ffmpeg exit 1: clip.mp4: Invalid data found when processing input']);
  });

  it('returns a clear error without a --file fallback when the video send is rejected', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args, options) {
        calls.push({ args, options });
        if (args.includes('-frames:v')) fs.writeFileSync(args.at(-1), 'jpeg');
        if (args.includes('--video')) return { code: 1, timedOut: false, stdout: JSON.stringify({ ok: false, error: { message: 'unsupported msg_type' } }), stderr: '' };
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_file123456789' } }), stderr: '' };
      },
    }, quietLogger);
    await assert.rejects(lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'demo.mp4'), name: 'demo.mp4' }, idempotency_key: 'kf' }),
    /send video failed: unsupported msg_type.*Drive/);
    assert.ok(!calls.some(({ args }) => args.includes('--file')));
    assert.deepEqual(fs.readdirSync(tempDir), []);
  });

  it('sends other video-like extensions such as .m4v as plain files without ffmpeg', async () => {
    const { lark, calls, tempDir } = client(() => ({ message_id: 'om_file123456789' }));
    await lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'clip.m4v'), name: 'clip.m4v' }, idempotency_key: 'km' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[calls[0].args.indexOf('--file') + 1], './clip.m4v');
  });

  it('names the containers Lark cannot send at all, with a way forward', () => {
    for (const name of ['clip.mkv', 'clip.WEBM', 'clip.avi']) {
      assert.match(unsendableVideoError(`/frozen/${name}`).message, new RegExp(`cannot send ${name.replace('.', '\\.')}.*\\.mp4.*Drive`));
    }
    for (const name of ['clip.mp4', 'clip.mov', 'clip.m4v', 'report.pdf']) assert.equal(unsendableVideoError(`/frozen/${name}`), null);
  });

  it('sends Ogg Opus audio as a voice message instead of an attachment', async () => {
    const { lark, calls, tempDir } = client(() => ({ message_id: 'om_voice12345678' }));
    voiceFile(tempDir, 'reply.OPUS', 13);
    const sent = await lark.replyMessage({ message_id: 'om_target1234567', reply_in_thread: true,
      content: { type: 'file', path: path.join(tempDir, 'reply.OPUS'), name: 'reply.OPUS' }, idempotency_key: 'ka' });
    assert.deepEqual(sent, { message_id: 'om_voice12345678' });
    const send = calls.at(-1);
    assert.equal(send.options.cwd, tempDir);
    assert.ok(send.args.includes('--reply-in-thread'));
    assert.equal(send.args[send.args.indexOf('--audio') + 1], './reply.OPUS');
    assert.ok(!send.args.includes('--file'));
    assert.equal(send.args[send.args.indexOf('--idempotency-key') + 1], 'ka');
    assert.equal(calls.length, 1, 'Ogg Opus needs no conversion');
  });

  it('converts a .opus that is a bare Opus stream instead of sending a 00:01 bubble', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    fs.writeFileSync(path.join(tempDir, 'reply.opus'), 'OpusHead in a bare stream, no Ogg page');
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args, options) {
        calls.push({ command, args, options });
        if (command === 'ffmpeg') {
          voiceFile(path.dirname(args.at(-1)), path.basename(args.at(-1)), 10);
          return { code: 0, timedOut: false, stdout: '', stderr: '' };
        }
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_voice12345678' } }), stderr: '' };
      },
    }, quietLogger);
    await lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'reply.opus'), name: 'reply.opus' }, idempotency_key: 'kr' });
    assert.equal(calls.filter(({ command }) => command === 'ffmpeg').length, 1);
    assert.match(calls.at(-1).args[calls.at(-1).args.indexOf('--audio') + 1], /^\.\/\.voice-[^/]+\/voice\.opus$/);
  });

  it('uploads the exact length and sends the file key when the deployment asks for it', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    voiceFile(tempDir, 'reply.opus', 13);
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000, larkVoiceExactDuration: true }, {
      async run(command, args, options) {
        calls.push({ command, args, options });
        const data = args.includes('files') ? { file_key: 'file_v3_voice123456' } : { message_id: 'om_voice12345678' };
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
      },
    }, quietLogger);
    const sent = await lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'reply.opus'), name: 'reply.opus' }, idempotency_key: 'kx' });
    assert.deepEqual(sent, { message_id: 'om_voice12345678' });
    const upload = calls[0];
    assert.deepEqual(upload.args.slice(2, 7), ['im', 'files', 'create', '--as', 'bot'], 'the upload is its own call');
    const body = JSON.parse(upload.args[upload.args.indexOf('--data') + 1]);
    assert.deepEqual(body, { file_type: 'opus', file_name: 'reply.opus', duration: 13_000 },
      'duration is the exact millisecond count, not lark-cli rounds it up to whole seconds');
    assert.equal(upload.args[upload.args.indexOf('--file') + 1], 'file=./reply.opus');
    assert.equal(upload.options.cwd, tempDir);
    const send = calls.at(-1);
    assert.equal(send.args[send.args.indexOf('--audio') + 1], 'file_v3_voice123456');
    assert.equal(send.args[send.args.indexOf('--idempotency-key') + 1], 'kx');
    assert.ok(!send.args.includes('--file'), 'the key is sent as a voice message, not an attachment');
  });

  it('sends the bytes as an attachment when the deployment allows it and no conversion is possible', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    fs.writeFileSync(path.join(tempDir, 'reply.mp3'), 'mp3 bytes');
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000, larkVoiceFileFallback: true }, {
      async run(command, args) {
        calls.push({ command, args });
        if (command === 'ffmpeg') throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
        const data = args.includes('files') ? { file_key: 'file_v3_audio123456' } : { message_id: 'om_file123456789' };
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data }), stderr: '' };
      },
    }, quietLogger);
    const sent = await lark.replyMessage({ message_id: 'om_target1234567', reply_in_thread: true,
      content: { type: 'file', path: path.join(tempDir, 'reply.mp3'), name: 'reply.mp3' }, idempotency_key: 'kf' });
    assert.deepEqual(sent, { message_id: 'om_file123456789' });
    const upload = calls.find(({ args }) => args.includes('files'));
    const body = JSON.parse(upload.args[upload.args.indexOf('--data') + 1]);
    assert.deepEqual(body, { file_type: 'stream', file_name: 'reply.mp3' },
      'stream keeps an opus-typed file message from being rejected with 230055');
    const send = calls.at(-1);
    assert.equal(send.args[send.args.indexOf('--file') + 1], 'file_v3_audio123456');
    assert.ok(send.args.includes('--reply-in-thread'));
    assert.ok(!send.args.includes('--audio'));
  });

  it('warns about the unused upload when the fallback attachment send fails', async () => {
    const warnings = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    fs.writeFileSync(path.join(tempDir, 'reply.mp3'), 'mp3 bytes');
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000, larkVoiceFileFallback: true }, {
      async run(command, args) {
        if (command === 'ffmpeg') throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
        if (args.includes('files')) {
          return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { file_key: 'file_v3_audio123456' } }), stderr: '' };
        }
        return { code: 1, timedOut: false, stdout: JSON.stringify({ ok: false, error: { message: 'send failed' } }), stderr: '' };
      },
    }, { ...quietLogger, warn: (message, fields) => warnings.push({ message, fields }) });
    await assert.rejects(lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'reply.mp3'), name: 'reply.mp3' }, idempotency_key: 'ko' }),
    /send attachment failed: send failed/);
    assert.deepEqual(warnings.map(({ message }) => message), ['lark_voice_fallback_to_file', 'lark_voice_upload_orphaned']);
  });

  it('still fails the delivery when the fallback is off', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command) {
        if (command === 'ffmpeg') throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' };
      },
    }, quietLogger);
    await assert.rejects(lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'reply.wav'), name: 'reply.wav' }, idempotency_key: 'kn' }),
    /voice messages only as Ogg Opus.*ffmpeg could not run/);
  });

  it('converts another audio container to Opus from the frozen directory and sends that', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args, options) {
        calls.push({ command, args, options });
        if (command === 'ffmpeg') {
          voiceFile(path.dirname(args.at(-1)), path.basename(args.at(-1)), 10);
          return { code: 0, timedOut: false, stdout: '', stderr: '' };
        }
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_voice12345678' } }), stderr: '' };
      },
    }, quietLogger);
    const sent = await lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'reply.mp3'), name: 'reply.mp3' }, idempotency_key: 'kc' });
    assert.equal(sent.message_id, 'om_voice12345678');
    const convert = calls.find(({ command }) => command === 'ffmpeg');
    assert.deepEqual(convert.args.slice(0, 2), ['-y', '-i']);
    assert.equal(convert.args[2], path.join(tempDir, 'reply.mp3'));
    for (const flag of ['-ac', '1', '-ar', '48000', '-c:a', 'libopus']) assert.ok(convert.args.includes(flag), flag);
    assert.equal(convert.options.timeoutMs, LARK_AUDIO_CONVERT_TIMEOUT_MS);
    const send = calls.at(-1);
    assert.equal(send.options.cwd, tempDir);
    assert.match(send.args[send.args.indexOf('--audio') + 1], /^\.\/\.voice-[^/]+\/voice\.opus$/);
    assert.ok(!send.args.includes('--file'));
    assert.deepEqual(fs.readdirSync(tempDir), [], 'the converted copy is removed');
  });

  it('keeps the conversion error and never falls back to a file when ffmpeg cannot run', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args) {
        calls.push({ command, args });
        if (command === 'ffmpeg') throw Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' });
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_file123456789' } }), stderr: '' };
      },
    }, quietLogger);
    await assert.rejects(lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'reply.wav'), name: 'reply.wav' }, idempotency_key: 'kw' }),
    /voice messages only as Ogg Opus.*ffmpeg could not run.*-c:a libopus reply\.opus/);
    assert.ok(!calls.some(({ args }) => args.includes('--file') || args.includes('--audio')));
    assert.deepEqual(fs.readdirSync(tempDir), []);
  });

  it('reports the rejected voice send with a way forward instead of resending it as a file', async () => {
    const calls = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-'));
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir, sendTimeoutMs: 5000 }, {
      async run(command, args) {
        calls.push({ command, args });
        if (args.includes('--audio')) {
          return { code: 1, timedOut: false, stdout: JSON.stringify({ ok: false, error: { message: 'file type not supported' } }), stderr: '' };
        }
        return { code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data: { message_id: 'om_file123456789' } }), stderr: '' };
      },
    }, quietLogger);
    voiceFile(tempDir, 'clip.ogg', 5);
    await assert.rejects(lark.sendMessage({ chat_id: 'oc_chat12345678',
      content: { type: 'file', path: path.join(tempDir, 'clip.ogg'), name: 'clip.ogg' }, idempotency_key: 'ko' }),
    /send voice message failed: file type not supported.*Ogg Opus.*convert the audio to \.opus/);
    assert.ok(!calls.some(({ args }) => args.includes('--file')));
  });

  it('tells audio extensions apart from ordinary attachments', () => {
    for (const name of ['a.opus', 'a.OGG', 'a.mp3', 'a.wav', 'a.m4a', 'a.flac', 'a.oga']) {
      assert.equal(isLarkAudio(`/frozen/${name}`), true, name);
    }
    for (const name of ['a.mp4', 'a.pdf', 'a.txt', 'a.zip']) assert.equal(isLarkAudio(`/frozen/${name}`), false, name);
    assert.equal(needsOpusConversion('/frozen/a.opus'), false);
    assert.equal(needsOpusConversion('/frozen/a.ogg'), false);
    assert.equal(needsOpusConversion('/frozen/a.oga'), true, 'lark-cli --audio takes only .opus and .ogg');
    assert.equal(needsOpusConversion('/frozen/a.mp3'), true);
  });

  it('renders inline and prefixed mentions without ever sending @all', () => {
    assert.equal(renderMentions('@Alice owns this', [{ id: 'ou_alice', name: 'Alice' }, { id: 'ou_bob' }]),
      '<at user_id="ou_bob"></at> <at user_id="ou_alice"></at> owns this');
    assert.equal(renderMentions('hi <at user_id="all">everyone</at>', []), 'hi 所有人');
  });

  it('reacts, removes a reaction and retracts with structured payloads', async () => {
    const { lark, calls } = client((args) => (args.includes('create') ? { reaction_id: 'reaction_1' } : {}));
    assert.deepEqual(await lark.reactMessage({ message_id: 'om_target1234567', emoji_type: 'OK' }), { reaction_id: 'reaction_1' });
    await lark.deleteReaction({ message_id: 'om_target1234567', reaction_id: 'reaction_1' });
    await lark.retractMessage({ message_id: 'om_sent123456789' });
    assert.deepEqual(calls.map(({ args }) => args.slice(3)), [
      ['reactions', 'create', '--as', 'bot', '--params', '{"message_id":"om_target1234567"}',
        '--data', '{"reaction_type":{"emoji_type":"OK"}}', '--format', 'json'],
      ['reactions', 'delete', '--as', 'bot', '--message-id', 'om_target1234567', '--reaction-id', 'reaction_1', '--format', 'json'],
      ['messages', 'delete', '--as', 'bot', '--params', '{"message_id":"om_sent123456789"}', '--format', 'json', '--yes'],
    ]);
  });

  it('lists every joined-chat page and filters names locally', async () => {
    const pages = [
      { chats: [{ chat_id: 'oc_first1234567', name: 'Alpha\nteam', chat_status: 'normal' }], has_more: true, page_token: 'p2' },
      { chats: [{ chat_id: 'oc_second123456', name: 'Beta', chat_status: 'normal' }], has_more: false },
      { external: false },
    ];
    const { lark, calls } = client(() => pages.shift());
    const result = await lark.listChats({ query: 'alpha' });
    assert.deepEqual(result, { chats: [{ chat_id: 'oc_first1234567', name: 'Alpha team', chat_status: 'normal', chat_type: 'group', external: false }], has_more: false });
    assert.ok(calls[1].args.includes('p2'));
    const at = (args, flag) => args[args.indexOf(flag) + 1];
    assert.deepEqual([at(calls[0].args, '--as'), at(calls[0].args, '--types')], ['bot', 'group']);
  });

  it('lists the user\'s own chats, private ones marked, most recent first and only the pages it needs', async () => {
    const pages = [
      { chats: [{ chat_id: 'oc_team12345678', name: 'Team', chat_status: 'normal', chat_mode: 'group' },
        { chat_id: 'oc_p2p123456789', name: 'Li Si', chat_status: 'normal', chat_mode: 'p2p', p2p_target_id: 'ou_lisi' }],
      has_more: true, page_token: 'p2' },
      { chats: [{ chat_id: 'oc_later1234567', name: 'Later', chat_status: 'normal', chat_mode: 'topic' }], has_more: false },
    ];
    const { lark, calls } = client(() => pages.shift());
    const result = await lark.listChats({ as: 'user', limit: 2 });
    assert.deepEqual(result.chats.map((chat) => [chat.chat_id, chat.chat_type]), [['oc_team12345678', 'group'], ['oc_p2p123456789', 'p2p']]);
    assert.equal(result.has_more, true);
    assert.equal(calls.length, 1, 'no page past the limit');
    const at = (args, flag) => args[args.indexOf(flag) + 1];
    assert.deepEqual([at(calls[0].args, '--as'), at(calls[0].args, '--types'), at(calls[0].args, '--sort')], ['user', 'p2p,group', 'active_time']);
  });

  it('downloads a message resource into the private media directory', async () => {
    const { lark, calls, tempDir } = client((args, options) => {
      fs.writeFileSync(path.join(options.cwd, `${args[args.indexOf('--output') + 1]}.png`), 'png');
      return { saved_path: `${args[args.indexOf('--output') + 1]}.png` };
    });
    const { media: [item] } = await lark.getMedia({ message_id: 'om_image12345678', key: 'img_abcdefgh1234' });
    assert.equal(path.dirname(item.path), path.join(tempDir, 'media'));
    assert.deepEqual([item.kind, item.mime_type, item.size], ['image', 'image/png', 3]);
    assert.deepEqual(calls[0].args.slice(3, 13), ['+messages-resources-download', '--as', 'bot',
      '--message-id', 'om_image12345678', '--file-key', 'img_abcdefgh1234', '--type', 'image', '--output']);
  });

  for (const key of ['v2_sticker12345678', 'v3_0013b_sticker12345678']) {
    it(`downloads a sticker (${key.slice(0, 3)}) as type=file and returns it as an image by its bytes`, async () => {
      const gif = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
      const { lark, calls } = client((args, options) => {
        if (args.includes('GET')) return { items: [{ message_id: 'om_sticker1234567', msg_type: 'sticker' }] };
        const output = args[args.indexOf('--output') + 1];
        fs.writeFileSync(path.join(options.cwd, output), gif);
        return { saved_path: output };
      });
      const { media: [item] } = await lark.getMedia({ message_id: 'om_sticker1234567', key });
      assert.deepEqual([item.kind, item.mime_type, item.size], ['image', 'image/gif', gif.length]);
      assert.ok(calls[0].args.includes('/open-apis/im/v1/messages/om_sticker1234567'));
      assert.deepEqual(calls[1].args.slice(3, 13), ['+messages-resources-download', '--as', 'bot',
        '--message-id', 'om_sticker1234567', '--file-key', key, '--type', 'file', '--output']);
    });
  }

  it('treats a non-img_/file_ key as a plain file when the message is not a sticker', async () => {
    const { lark } = client((args, options) => {
      if (args.includes('GET')) return { items: [{ msg_type: 'file' }] };
      const output = args[args.indexOf('--output') + 1];
      fs.writeFileSync(path.join(options.cwd, output), 'GIF89a');
      return { saved_path: output };
    });
    const { media: [item] } = await lark.getMedia({ message_id: 'om_file123456789', key: 'v3_0013b_notsticker1' });
    assert.deepEqual([item.kind, item.mime_type], ['file', 'application/octet-stream']);
  });

  it('reports an unreadable sticker instead of failing, but still fails other resources', async () => {
    const calls = [];
    const lark = new LarkClient({ profile: 'bot-profile', larkCliBin: '/fake/lark-cli', projectDir: '/project',
      tempDir: fs.mkdtempSync(path.join(os.tmpdir(), 'lark-im-')), sendTimeoutMs: 5000 }, {
      async run(command, args) {
        calls.push(args);
        return { code: 1, timedOut: false, stdout: JSON.stringify({ ok: false, error: { message: 'code 234001 unsupported' } }), stderr: '' };
      },
    }, quietLogger);
    const result = await lark.getMedia({ message_id: 'om_sticker1234567', key: 'v3_0013b_sticker12345678' });
    assert.deepEqual(result.media, []);
    assert.match(result.notice, /sticker file_key=v3_0013b_sticker12345678 could not be read/);
    await assert.rejects(lark.getMedia({ message_id: 'om_image12345678', key: 'img_abcdefgh1234' }), /234001/);
  });
});

describe('non-Ark child environment', () => {
  it('strips every Ark credential and session alias', () => {
    const environment = sanitizeNonArkChildEnv({
      PATH: '/bin',
      LARK_APP_ID: 'keep-for-lark',
      ARK_API_KEY: 'remove',
      ARK_SESSION_ID: 'remove',
      OV_SUPERAGENT_VOLC_SESSION_ID: 'remove',
      SESSION_ID: 'remove',
    });
    assert.equal(environment.PATH, '/bin');
    assert.equal(environment.LARK_APP_ID, 'keep-for-lark');
    assert.equal(environment.ARK_API_KEY, undefined);
    assert.equal(environment.ARK_SESSION_ID, undefined);
    assert.equal(environment.OV_SUPERAGENT_VOLC_SESSION_ID, undefined);
    assert.equal(environment.SESSION_ID, undefined);
  });
});

describe('Lark chat lookup', () => {
  it('gets a group name with the schema-verified bot chat command', async () => {
    const calls = [];
    const registry = {
      async run(command, args, options) {
        calls.push({ command, args, options });
        return {
          code: 0,
          timedOut: false,
          stdout: JSON.stringify({ data: { name: '项目讨论群' } }),
          stderr: '',
        };
      },
    };
    const client = new LarkClient({
      profile: 'test-profile',
      larkCliBin: '/fake/lark-cli',
      projectDir: '/tmp',
    }, registry, quietLogger);
    assert.equal(await client.getChatName('oc-private-chat'), '项目讨论群');
    assert.deepEqual(calls[0].args, [
      '--profile', 'test-profile',
      'im', 'chats', 'get',
      '--as', 'bot',
      '--chat-id', 'oc-private-chat',
      '--format', 'json',
    ]);
    assert.equal(calls[0].options.timeoutMs, 15_000);
  });

  it('surfaces chat lookup permission failures for daemon retry handling', async () => {
    const registry = {
      async run() {
        return { code: 1, timedOut: false, stdout: '', stderr: 'permission denied' };
      },
    };
    const client = new LarkClient({
      profile: 'test-profile',
      larkCliBin: '/fake/lark-cli',
      projectDir: '/tmp',
    }, registry, quietLogger);
    await assert.rejects(() => client.getChatName('oc-private-chat'), /permission denied/);
  });
});

describe('Lark meeting transport', () => {
  it('subscribes to IM, card callbacks, document comments, and the three VC push event types', () => {
    assert.deepEqual(SUBSCRIBED_EVENT_TYPES, [
      'im.message.receive_v1',
      'card.action.trigger',
      'im.message.recalled_v1',
      'im.message.reaction.created_v1',
      'im.message.reaction.deleted_v1',
      'drive.notice.comment_add_v1',
      'vc.bot.meeting_invited_v1',
      'vc.bot.meeting_activity_v1',
      'vc.bot.meeting_ended_v1',
    ]);
  });

  it('uses application identity for invite-correlated joins and cursor recovery', async () => {
    const calls = [];
    const registry = {
      async run(command, args, options) {
        calls.push({ command, args, options });
        if (args.includes('+meeting-join')) {
          return {
            code: 0,
            timedOut: false,
            stdout: JSON.stringify({ ok: true, data: { meeting: { id: '734000000000000001' } } }),
            stderr: '',
          };
        }
        if (args.includes('+meeting-leave')) {
          return {
            code: 0,
            timedOut: false,
            stdout: JSON.stringify({ ok: true, data: {} }),
            stderr: '',
          };
        }
        return {
          code: 0,
          timedOut: false,
          stdout: JSON.stringify({ ok: true, data: { events: [], page_token: 'next' } }),
          stderr: '',
        };
      },
    };
    const client = new LarkClient({
      profile: 'test-profile',
      larkCliBin: '/fake/lark-cli',
      projectDir: '/tmp',
      sendTimeoutMs: 5_000,
    }, registry, quietLogger);
    await client.joinMeeting({ meetingNumber: '123456789', callId: 'call-123' });
    await client.listMeetingEvents({ meetingId: '734000000000000001', pageToken: 'cursor' });
    await client.leaveMeeting('734000000000000001');
    assert.deepEqual(calls[0].args, [
      '--profile', 'test-profile', 'vc', '+meeting-join', '--as', 'bot',
      '--meeting-number', '123456789', '--call-id', 'call-123', '--format', 'json',
    ]);
    assert.deepEqual(calls[1].args, [
      '--profile', 'test-profile', 'vc', '+meeting-events', '--as', 'bot',
      '--meeting-id', '734000000000000001', '--page-token', 'cursor',
      '--page-all', '--format', 'json',
    ]);
    assert.deepEqual(calls[2].args, [
      '--profile', 'test-profile', 'vc', '+meeting-leave', '--as', 'bot',
      '--meeting-id', '734000000000000001', '--format', 'json',
    ]);
  });
});

describe('Lark subscriber process group', () => {
  async function waitUntilDead(pid, timeoutMs = 4_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); } catch (error) {
        if (error.code === 'ESRCH') return true;
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  }

  it('reaps leftover group members when the subscriber leader exits', {
    skip: process.platform === 'win32',
  }, async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lark-subscriber-tree-'));
    const pidFile = path.join(directory, 'child.pid');
    const fakeLark = path.join(directory, 'fake-lark.mjs');
    fs.writeFileSync(fakeLark, `#!/usr/bin/env node
      import { spawn } from 'node:child_process';
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      if (args.includes('event')) {
        const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        setTimeout(() => process.exit(0), 50);
      } else {
        process.exit(0);
      }
    `, { mode: 0o700 });

    const unexpected = [];
    const client = new LarkClient({
      profile: 'test-profile',
      larkCliBin: fakeLark,
      projectDir: directory,
      maxEventBytes: 1_000_000,
    }, { register: (child) => child }, quietLogger);

    let descendantPid = 0;
    try {
      client.startSubscription(() => {}, (exit) => unexpected.push(exit));
      const deadline = Date.now() + 4_000;
      while (unexpected.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(unexpected.length, 1, 'subscriber leader should exit on its own');
      assert.ok(fs.existsSync(pidFile), 'leader must have spawned a descendant');
      descendantPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8'), 10);
      assert.equal(await waitUntilDead(descendantPid), true, 'descendant should die with the leader group');
    } finally {
      if (descendantPid) {
        try { process.kill(descendantPid, 'SIGKILL'); } catch {}
      }
      await client.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
