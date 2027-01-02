// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getConnectorManifest } from '../src/connectors/catalog.mjs';
import { ConnectorManager, ConnectorProcess } from '../src/connectors/process.mjs';
import { resultMessage } from '../src/connectors/protocol.mjs';
import { invokeOperation } from '../src/connectors/operations.mjs';
import { clientIdFor } from '../src/weixin/client-id.mjs';
import { sendWeixinMessage } from '../src/weixin/send.mjs';
import { sendDws } from '../src/dingtalk/dws.mjs';
import { sendGroup } from '../src/dingtalk/api.mjs';
import { timerReceipt, storedTimerReceipt } from '../src/timer-receipt.mjs';
import { QQApi } from '../src/qq/api.mjs';
import { SlackApi } from '../src/slack/api.mjs';
import { TelegramApi } from '../src/telegram/api.mjs';
import { OneBotSocket } from '../src/onebot/api.mjs';
import { test } from 'node:test';
import { larkConnectors, larkSuccess } from './action-fixture.mjs';
import { logger, OWNER } from './timer-fixture.mjs';

const chat = 'oc_test123';
const group = 'dtc_Z3JvdXA';
const valid = { message_id: 'om_delivery123456', chat_id: chat };
const text = { chat_id: chat, content: { type: 'markdown', text: 'Report' }, idempotency_key: 'fixture' };
const strict = { ...text, require_receipt: true };

function stored(result, changes) {
  return {
    status: 'SENT', sent_at_ms: 1, idempotency_key: text.idempotency_key,
    remote_message_id: result?.message_id ?? null, chat_id: chat,
    payload_json: JSON.stringify(text), result_json: JSON.stringify(result), ...changes,
  };
}

test('live and recovered timer sends require direct, consistent confirmation', () => {
  for (const result of [null, {}, [], { id: 'unknown' }, { message_id: ' ' }, { message_id: 'x\n' },
    { quoted: valid }, { ...valid, status: 'pending' }, { ...valid, ok: false }, { ...valid, dry_run: true },
    { ...valid, data: { error: 'failed' } }, { ...valid, data: { message_id: 'other' } },
    { ...valid, chat_id: 'other' }, { ...valid, ret: 1 }]) {
    assert.equal(timerReceipt('external', text, chat, 'key', result), false);
    assert.equal(storedTimerReceipt('external', stored(result)), false);
  }
  assert.ok(timerReceipt('external', text, chat, 'key', valid));
  assert.ok(storedTimerReceipt('external', stored(valid)));
  assert.equal(timerReceipt('lark', { user_id: 'owner' }, null, 'key', { ...valid, user_id: 'other' }), false);
  assert.equal(timerReceipt('lark', { message_id: valid.message_id }, chat, 'key', valid), false);
  for (const changes of [{ sent_at_ms: null }, { last_error: 'timeout' }, { status: 'UNCERTAIN' },
    { result_json: '{}' }, { payload_json: '{' }, { remote_message_id: 'other' }]) {
    assert.equal(storedTimerReceipt('lark', stored(valid, changes)), false);
  }
});

test('Lark rejects ambiguous direct responses before normalizing them', async () => {
  for (const response of [larkSuccess({}), larkSuccess({ error: valid }), larkSuccess({ quote: valid }),
    larkSuccess({ ...valid, success: false }), { ...larkSuccess(valid), stdoutTruncated: true },
    ...['pending', 'queued', 'unconfirmed', 'unknown'].map(status => larkSuccess({ ...valid, status })),
    ...[{ message_id: 'other' }, { user_id: 'other' }, { error: 'failed' }, { status: 'pending' }]
      .map(extra => ({ code: 0, stdout: JSON.stringify({ ...extra, ok: true, data: valid }), stderr: '' }))]) {
    for (const content of [text.content, { type: 'card', card: { elements: [] } }]) {
      const wire = larkConnectors({ run: async () => response });
      await assert.rejects(wire.invoke('lark', 'message.send', { ...strict, content }), /receipt/);
      assert.equal(wire.calls.length, 1);
    }
  }
});

test('strict Lark receipts preserve an explicit chat type and reject conflicting envelopes', async () => {
  for (const action of ['message.send', 'message.reply']) {
    const call = (response, input = strict) => {
      const wire = larkConnectors({ run: async () => ({ code: 0, stdout: JSON.stringify(response), stderr: '' }) });
      return wire.invoke('lark', action, action === 'message.send' ? input : { ...input, message_id: 'om_original' });
    };
    const group = { ...valid, chat_type: 'group' };
    assert.equal((await call({ ok: true, data: group })).chat_type, 'group');
    assert.equal((await call({ ok: true, chat_type: 'group', data: valid })).chat_type, 'group');
    assert.equal((await call({ ok: true, ...group })).chat_type, 'group');
    assert.equal((await call({ chat_type: 'p2p', data: { ...valid, chat_type: 'p2p' } })).chat_type, 'p2p');
    await assert.rejects(call({ chat_type: 'p2p', data: group }), /receipt/);
    await assert.rejects(call({ chat_type: 'group', data: { ...valid, chat_type: 'p2p' } }), /receipt/);
    assert.equal((await call({ ok: true, data: group }, text)).chat_type, undefined);
  }
});

test('only a definite withdrawn reply rejection is safe to classify as recalled', async () => {
  for (const conflict of [false, true]) {
    const wire = larkConnectors({ run: async () => ({ code: 1, stdout: '', stderr: JSON.stringify({
      ok: false, error: { code: 230011 }, ...(conflict && { data: valid }),
    }) }) });
    await assert.rejects(wire.invoke('lark', 'message.reply', { ...strict, message_id: 'om_original' }),
      error => (error.code === 'message_recalled') === !conflict);
  }
});

test('a real worker checks timer sends and replies without affecting concurrent ordinary sends', { timeout: 10000 }, async t => {
  const worker = new URL('../src/connectors/worker.mjs', import.meta.url);
  const mock = [
    "import { ProcessRegistry } from '" + new URL('../src/process-utils.mjs', import.meta.url) + "';",
    "import { LarkClient } from '" + new URL('../src/lark.mjs', import.meta.url) + "';",
    "LarkClient.prototype.preflight = async () => ({});",
    "ProcessRegistry.prototype.run = async () => {",
    "  await new Promise(resolve => setImmediate(resolve));",
    "  return " + JSON.stringify(larkSuccess({ quote: valid })) + ";",
    "};",
  ].join('\n');
  const proc = new ConnectorProcess('lark', { sendTimeoutMs: 3500 }, null, logger);
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
    fileURLToPath(worker), 'lark'], { env: { ...process.env, PERSONAL_AGENT_CONNECTOR_CONFIG: JSON.stringify({
      profile: 'fixture', larkCliBin: 'unused', sendTimeoutMs: 1000,
    }) }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode == null) child.kill(); });
  proc.child = child;
  createInterface({ input: child.stdout }).on('line', line => proc.handleLine(line));
  await proc.request('check', {}, 3500);
  proc.checked = true;
  const [send, reply, ordinary] = await Promise.allSettled([
    proc.invoke('message.send', strict),
    proc.invoke('message.reply', { ...strict, message_id: 'om_original' }),
    proc.invoke('message.send', text),
  ]);
  for (const result of [send, reply]) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /receipt/);
  }
  assert.equal(ordinary.value.message_id, valid.message_id);
  await proc.request('stop', {}, 3500);
});

test('the internal flag stays out of external requests and contradictory envelopes are rejected', async () => {
  const proc = new ConnectorProcess({ type: 'example', id: 'example', command: 'fake' }, {}, null, logger);
  let sent;
  proc.checked = true;
  proc.child = { stdin: { write(line) {
    sent = JSON.parse(line);
    const response = resultMessage(sent.id, valid);
    response.error = 'unconfirmed';
    proc.handleLine(JSON.stringify(response));
  } } };
  await assert.rejects(proc.invoke('message.send', strict), /Conflicting/);
  assert.deepEqual(sent.payload.input, text);
  assert.deepEqual(await proc.invoke('message.send', text), valid);
});

test('Slack file and DingTalk group receipts cannot cross tools or targets', () => {
  const file = { content: { type: 'file' } };
  const receipt = { file_id: 'F987', message_id: null, chat_id: chat };
  const key = { process_query_key: 'confirmed', chat_id: group };
  assert.ok(timerReceipt('slack', file, chat, 'key', receipt));
  assert.ok(!timerReceipt('slack', text, chat, 'key', receipt));
  assert.ok(!timerReceipt('slack', file, 'other', 'key', receipt));
  assert.ok(!timerReceipt('dingtalk', text, chat, 'key', receipt));
  assert.ok(timerReceipt('dingtalk', text, group, 'key', key));
  assert.ok(!timerReceipt('dingtalk', { user_id: 'user' }, group, 'key', key));
  assert.ok(!timerReceipt('slack', text, group, 'key', key));
  assert.ok(!timerReceipt('dingtalk', text, 'dtd_direct', 'key', { ...key, chat_id: 'dtd_direct' }));
});

const strictSend = sendMessage => invokeOperation({ sendMessage }, 'message.send', { require_receipt: true });

test('DWS rejects conflicting group confirmation but keeps file polling within a single send', async () => {
  const responses = [
    { data: { deliveryStatus: 'delivered', openConversationId: 'other', openMessageId: 'id' } },
    { sendReceipt: { openTaskId: 'task', status: 'pending', sendStatus: 'PENDING' } },
    { messageRef: { openConversationId: chat, openMessageId: 'id' } },
  ];
  const registry = { run: async () => ({ code: 0, stdout: JSON.stringify(responses.shift()) }) };
  const send = file => strictSend(() => sendDws(registry, {}, { group: chat, text: 'hello', timeoutMs: 1000, file }));
  await assert.rejects(send(), /another group/);
  assert.equal(await send('local.txt'), 'id');
  assert.equal(responses.length, 0);
});

test('DWS file confirmation is bound to the upload task, delivery state and group', async () => {
  const messageRef = { openConversationId: chat, openMessageId: 'file-id' };
  const upload = { sendReceipt: { openTaskId: 'task' } };
  const send = async (query, strict = true, initial = upload) => {
    const replies = [initial, query];
    const registry = { run: async (_, args) => {
      if (replies.length === 1) assert.equal(args[args.indexOf('--open-task-id') + 1], 'task');
      return { code: 0, stdout: JSON.stringify(replies.shift()) };
    } };
    const run = () => sendDws(registry, {}, { group: chat, file: 'local.txt', timeoutMs: 500 });
    return strict ? strictSend(run) : run();
  };
  for (const fields of [
    { openTaskId: 'other' }, { result: { openTaskId: 'other' } },
    { result: { sendStatus: 'FAILED' } }, { sendStatus: 'PENDING' },
    { result: { sendStatus: 'PENDING' } }, { readyForMessageActions: false },
    { sendStatus: 'SUCCESS', deliveryStatus: 'FAILED' },
    { conversationId: 'other' }, { result: { openConversationId: 'other' } },
    { result: { messageRef: { ...messageRef, openMessageId: 'other' } } },
    { messageRef: { ...messageRef, conversationId: 'other' } },
  ]) await assert.rejects(send({ messageRef, ...fields }), /Conflicting/);
  await assert.rejects(send(null, true, { sendReceipt: { messageRef, sendStatus: 'FAILED' } }), /Conflicting/);
  assert.equal(await send({ messageRef, openTaskId: 'task', result: { sendStatus: 'SUCCESS' } }), 'file-id');
  assert.equal(await send({ messageRef }), 'file-id');
  assert.equal(await send(null, true, { sendReceipt: { messageRef } }), 'file-id');
  assert.equal(await send({ messageRef, openTaskId: 'other' }, false), 'file-id');
});

test('strict Slack file completion confirms the uploaded file before asynchronous sharing', async () => {
  const file = { bytes: Buffer.from('report'), name: 'report.txt', channel: 'C12345' };
  const id = 'F12345';
  const upload = async (completion, strict = true) => {
    const replies = [{ ok: true, upload_url: 'https://files.slack.com/upload/test', file_id: id },
      {}, { ok: true, ...completion }];
    const api = new SlackApi('xoxb-' + 'x'.repeat(12), { fetchImpl: async () => Response.json(replies.shift()) });
    const run = () => api.upload(file, AbortSignal.timeout(1000));
    return strict ? strictSend(run) : run();
  };
  for (const result of [
    { files: [{ id: 'F98765' }] }, { files: [{ id }, { id: 'F98765' }] },
    { files: [{ id, error: 'failed' }] }, { files: [{ id }], channel_id: 'C98765' },
    { files: [{ id }], file_id: 'F98765' }, { files: [{ id, channel_id: 'C98765' }] },
    { files: [] }, { file_id: 'F98765' },
  ]) await assert.rejects(upload(result), /Conflicting/);
  assert.equal(await upload({ files: [{ id }] }), id);
  assert.equal(await upload({ files: [{ id: 'F98765' }] }, false), id);
  const api = new SlackApi('xoxb-' + 'x'.repeat(12), {
    fetchImpl: async () => Response.json({ ok: true, file: { id: 'F98765' } }),
  });
  await assert.rejects(strictSend(() => api.call('files.info', { file: id })), /Conflicting/);
});

test('raw provider error indicators survive normalization, including contradictory rate limits', async () => {
  let result;
  let calls = 0;
  const fetchImpl = async () => { calls++; return Response.json(result); };
  const slack = new SlackApi('xoxb-' + 'x'.repeat(12), { fetchImpl });
  const telegram = new TelegramApi('1:' + 'x'.repeat(20), { fetchImpl });
  const qq = new QQApi({ appId: '1', appSecret: 'x'.repeat(16) }, { fetchImpl });
  const signal = AbortSignal.timeout(1000);
  result = { ok: true, error: 'ratelimited', ts: '12.12', channel: chat };
  await assert.rejects(strictSend(() => slack.send('chat.postMessage', {}, signal)), /Conflicting/);
  result = { ok: true, error_code: 429, parameters: { retry_after: 1 }, result: { message_id: 7 } };
  await assert.rejects(strictSend(() => telegram.send('sendMessage', {}, signal)));
  result = { id: 'id', error: 'failed' };
  await assert.rejects(strictSend(() => qq.json('/fixture', {}, signal)));
  assert.equal(calls, 3);
  const socket = new OneBotSocket({ url: 'ws://127.0.0.1:1', token: '' });
  socket.ws = { readyState: 1, send() {} };
  const answer = strictSend(() => socket.call('send_msg'));
  [...socket.calls.values()][0].answer({ retcode: 0, status: 'ok', data: { message_id: 9, error: 'failed' } });
  await assert.rejects(answer, /Conflicting/);
});

test('Weixin real send, normalized response and history require a matching client id even with a message id', async t => {
  const key = 'test-key';
  const payload = { chat_id: chat };
  const good = { client_id: clientIdFor(key, chat), message_id: 'wx', ret: 0, chat_id: chat };
  const bad = { ...good, client_id: 'unrelated' };
  const saved = result => storedTimerReceipt('weixin', {
    status: 'SENT', sent_at_ms: 1, idempotency_key: key, remote_message_id: result.message_id,
    payload_json: JSON.stringify(payload), result_json: JSON.stringify(result),
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json(bad));
  const state = { account: () => ({ token: 'fixture', userId: chat, baseUrl: 'https://fixture.invalid' }),
    contextToken: () => 'fixture' };
  await assert.rejects(strictSend(() => sendWeixinMessage({ state, to: chat,
    content: { type: 'markdown', text: 'hello' }, idempotencyKey: key })), /Conflicting/);
  assert.equal(saved(good), true);
  assert.equal(saved(bad), false);
  assert.equal(timerReceipt('weixin', payload, chat, key, bad), false);
});

test('DWS never accepts a queued file reference as a completed file', async () => {
  const registry = { run: async () => ({ code: 0, stdout: JSON.stringify({
    sendReceipt: { status: 'queued', messageRef: { openConversationId: chat, openMessageId: 'id' } },
  }) }) };
  await assert.rejects(strictSend(() => sendDws(registry, {}, { group: chat, file: 'local.txt', timeoutMs: 500 })), /Conflicting/);
});

test('Weixin requires an acknowledgement even when the client id matches', async (t) => {
  let data;
  t.mock.method(globalThis, 'fetch', async () => Response.json(data));
  const state = { account: () => ({ token: 'fixture', userId: chat, baseUrl: 'https://fixture.invalid' }),
    contextToken: () => 'fixture' };
  const send = () => strictSend(() => sendWeixinMessage({ state, to: chat, content: text.content, idempotencyKey: 'key' }));
  data = { ret: 0 };
  const result = await send();
  assert.ok(timerReceipt('weixin', text, chat, 'key', result));
  assert.ok(!timerReceipt('weixin', text, chat, 'another', result));
  data = {};
  assert.ok(!timerReceipt('weixin', text, chat, 'key', await send()));
  data = { ret: 0, to_user_id: 'other' };
  await assert.rejects(send(), /Conflicting/);
});

test('DingTalk rejects group acknowledgements for another destination', async (t) => {
  let response = { processQueryKey: 'confirmed', openConversationId: group };
  t.mock.method(globalThis, 'fetch', async () => Response.json(response));
  const send = () => strictSend(() => sendGroup({ group, text: 'hello', timeoutMs: 1000 }));
  assert.equal(await send(), 'confirmed');
  response.openConversationId = 'other';
  await assert.rejects(send(), /Conflicting/);
});

test('private alerts require a checked built-in target from the current primary login', async () => {
  const actor = '~dingtalk-owner:' + 'a'.repeat(64);
  for (const [channel, id, target] of [
    ['lark', OWNER.id, OWNER.target], ['dingtalk', actor, { user_id: actor }],
    ['slack', 'U1234', { chat_id: 'D1234' }], ['onebot', '1234', { chat_id: 'private:1234' }],
    ['telegram', '1234', { chat_id: '1234' }], ['qq', 'owner_42', { chat_id: 'owner_42' }],
    ['weixin', 'peer@im.wechat', { chat_id: 'peer@im.wechat' }],
  ]) {
    const manager = new ConnectorManager({ channel, connectors: [channel] }, null, logger);
    const proc = manager.connector(channel);
    proc.spawn = () => { proc.child = {}; };
    let owner = { id, target };
    proc.request = async op => op === 'spec' ? { manifest: getConnectorManifest(channel) } : { owner };
    await proc.preflight();
    assert.deepEqual(manager.privateOwner(channel), owner);
    proc.instance.command = 'example';
    assert.equal(manager.privateOwner(channel), null);
    delete proc.instance.command;
    owner = null;
    await proc.preflight();
    assert.equal(manager.privateOwner(channel), null);
    assert.deepEqual(manager.owner(channel), { id, target });
    owner = { id, target: { chat_id: 'group:123' } };
    await proc.preflight();
    assert.equal(manager.privateOwner(channel), null);
  }
});
