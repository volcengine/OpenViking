// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { checkDws, DWS_ALL_GROUPS, DWS_EVENT, DwsSubscription, markdownForDws, sendDws } from '../src/dingtalk/dws.mjs';
import { chatId, messageId, normalizeDwsMessage, normalizeMessage, parseMessageTarget } from '../src/dingtalk/events.mjs';
import { DingTalkGate } from '../src/dingtalk/gate.mjs';
import { loadPolicy, parsePolicy } from '../src/dingtalk/policy.mjs';
import { DingTalkClient } from '../src/dingtalk/client.mjs';
import { DingTalkState } from '../src/dingtalk/state.mjs';
import { pruneDwsMedia } from '../src/dingtalk/media.mjs';
import { ProcessRegistry } from '../src/process-utils.mjs';
import { spawn } from '../src/platform/index.mjs';
import { invokeOperation } from '../src/connectors/operations.mjs';
import { getConnectorManifest } from '../src/connectors/catalog.mjs';

const config = { cliBin: 'dws', profile: 'corp:user', tenantId: 'corp', robotOpenId: 'robot-open-id', selfOpenId: 'robot-open-id' };
const group = 'cidFixture/+=';
const fixture = {
  type: DWS_EVENT, conversation_id: group, message_id: 'msgFixture/+=',
  sender_open_dingtalk_id: 'sender-open-id', sender: 'member', content: '@Robot hello',
  event_time: 1_795_593_200_000,
};

test('DWS file and its quoted request preserve the exact file message ID', () => {
  const content = '[文件] paper.pdf fileId: paper-resource';
  const file = normalizeDwsMessage({ ...fixture, content }, { group, tenantId: config.tenantId });
  assert.equal(file.message.type, 'file');
  assert.deepEqual(file.content.attachments, [{ id: 'paper-resource', type: 'file', name: 'paper.pdf' }]);
  const followUp = normalizeDwsMessage({ ...fixture, message_id: 'request', content: 'Summarize',
    quoted_message: { conversation_id: group, message_id: fixture.message_id, content },
  }, { group, tenantId: config.tenantId });
  assert.equal(followUp.message.parent_id, file.message.id);
  assert.ok(followUp.content.text.includes(`Quoted [file name="paper.pdf" msg=${file.message.id}]`));
});

test('DWS downloads same-name attachments by message ID through the media operation', async t => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dws-media-test-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  let downloaded = 0;
  const client = new DingTalkClient({ tempDir }, { async run(bin, args, options) {
    const id = args[args.indexOf('--msg-ids') + 1];
    const messages = id === 'missing' ? [] : [{ messageId: id, conversationId: id === 'foreign' ? 'other' : group,
      resourceRefs: [{ resourceIdType: 'fileId', resourceId: id, name: 'same.pdf' }] }];
    if (!args.includes('--download-resources')) return { code: 0, stdout: JSON.stringify({ messages }) };
    downloaded += 1;
    if (id === 'failed') return { code: 0, stdout: JSON.stringify({ messages, resourceDownloads: { ok: false } }) };
    const localPath = 'files/same.pdf';
    await mkdir(path.join(options.cwd, 'files'));
    await writeFile(path.join(options.cwd, localPath), id);
    return { code: 0, stdout: JSON.stringify({ messages, resourceDownloads: { ok: true,
      downloads: [{ localPath, resourceId: id, messageId: id === 'first' ? '' : id, sizeBytes: id.length }],
    } }) };
  } });
  client.policy = parsePolicy({ dws: config, groups: { [group]: { channel: 'dws', strategy: 'ambient' } } });
  const media = id => invokeOperation(client, 'message.media', { message_id: messageId(group, id) });
  for (const [id, error] of [['missing', /not found/], ['foreign', /another group/]]) {
    await assert.rejects(media(id), error);
  }
  assert.equal(downloaded, 0);
  await assert.rejects(media('failed'), /download failed/);
  const paths = [];
  for (const id of ['first', 'second', 'first']) {
    const { media: [file] } = await media(id);
    assert.equal(file.name, 'same.pdf');
    assert.equal(file.mime_type, 'application/pdf');
    assert.equal(await readFile(file.path, 'utf8'), id);
    paths.push(file.path);
  }
  assert.equal(new Set(paths).size, 3);
  const expired = path.dirname(path.dirname(paths[0]));
  const old = new Date(Date.now() - 2 * 86_400_000);
  await utimes(expired, old, old);
  assert.equal(pruneDwsMedia(tempDir, 86_400_000), 1);
  await assert.rejects(readFile(paths[0]), { code: 'ENOENT' });
  assert.equal(await readFile(paths[1], 'utf8'), 'second');
});

test('DingTalk read queries use the configured profile and DWS group policy', async () => {
  const calls = [];
  const row = { conversationId: group, messageId: fixture.message_id, senderId: fixture.sender_open_dingtalk_id,
    sender: fixture.sender, createTime: '2026-11-25T12:00:00Z', text: 'Group history' };
  const pages = {
    '+my-groups': { groups: [{ conversationId: group, name: 'Team' }, { conversationId: 'disabled', name: 'Other' }] },
    '+messages-list': { messages: [row], hasMore: true },
    '+search-msg': { messages: [row] },
    '+chat-members-list': { conversationId: group, users: [{ openDingtalkId: fixture.sender_open_dingtalk_id, name: 'Member' }], bots: [] },
  };
  const client = new DingTalkClient({}, { async run(bin, args) {
    calls.push({ bin, args });
    return { code: 0, stdout: JSON.stringify(pages[args[3]]) };
  } });
  client.policy = parsePolicy({ defaultChannel: 'off', dws: config,
    groups: { [group]: { channel: 'dws', strategy: 'ambient' }, disabled: { channel: 'off' } } });
  const invoke = (operation, input) => invokeOperation(client, operation, input);
  const id = chatId(group);
  assert.deepEqual((await invoke('chat.list', {})).chats.map(chat => chat.chat_id), [id]);
  const history = await invoke('chat.messages', { chat_id: id, as: 'user' });
  assert.equal(history.has_more, true);
  assert.equal(history.messages[0].content, row.text);
  assert.equal(parseMessageTarget(history.messages[0].message_id).message, row.messageId);
  assert.equal((await invoke('message.search', { chat_id: id, query: 'history' })).messages.length, 1);
  assert.equal((await invoke('chat.members.list', { chat_id: id })).members[0].user_id, row.senderId);
  assert.ok(calls[3].args.includes('--single-page'));
  assert.ok(!calls[0].args.includes('--page-all'));
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.equal(call.bin, config.cliBin);
    assert.deepEqual(call.args.slice(0, 3), ['--profile', config.profile, 'chat']);
  }
  await assert.rejects(invoke('message.search', { query: 'private' }), /require chat_id/);
  await assert.rejects(invoke('chat.messages', { chat_id: chatId('disabled') }), /group enabled for DWS/);
  assert.deepEqual(await invoke('chat.messages', { chat_id: id, as: 'bot' }), history);
  assert.equal(calls.length, 5);
  assert.deepEqual(calls[4].args.slice(0, 3), ['--profile', config.profile, 'chat']);

  pages['+search-msg'].messages = [{ ...row, conversationId: 'disabled' }];
  await assert.rejects(invoke('message.search', { chat_id: id, query: 'history' }), /outside the requested group/);
  pages['+search-msg'] = {};
  await assert.rejects(invoke('message.search', { chat_id: id, query: 'history' }), /invalid messages array/);
  pages['+chat-members-list'].conversationId = 'disabled';
  await assert.rejects(invoke('chat.members.list', { chat_id: id }), /outside the requested group/);
});

test('DingTalk policy keeps default Stream and validates each explicit group route', () => {
  const policy = parsePolicy({ dws: config, groups: { [group]: { channel: 'dws', strategy: 'ambient' }, disabled: { channel: 'off' }, quoted: { channel: 'dws', strategy: 'reply-only' } } });
  assert.deepEqual(policy.dwsGroups, [group, 'quoted']);
  assert.equal(policy.route('quoted').strategy, 'reply-only');
  assert.equal(policy.route('legacy').channel, 'stream');
  assert.equal(policy.route('disabled').channel, 'off');
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: 'stream', strategy: 'ambient' } } }));
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: 'off', strategy: 'mention' } } }));
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: 'dws', strategy: 'mention' } } }),
    /strategy "mention" was renamed to "reply-only"/);
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: 'stream', strategy: 'reply-only' } } }),
    /Invalid DingTalk group channel or strategy/);
  assert.throws(() => parsePolicy({ defaultChannel: 'off' }), /requires an enabled/);
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: ['stream'], strategy: 'mention' } } }), /Invalid DingTalk group/);
});

test('DingTalk spec and check retain one policy until the worker is replaced', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-policy-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const policyFile = path.join(dataDir, 'dingtalk-policy.json');
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'personal-open-id' };
  await writeFile(policyFile, JSON.stringify({ dws }));
  const registry = { async run(_bin, args) {
    assert.deepEqual(args, ['--profile', config.profile, 'auth', 'status', '--format', 'json']);
    return { code: 0, stdout: '{"authenticated":true}' };
  } };
  const client = new DingTalkClient({ dataDir }, registry);
  const manifest = getConnectorManifest('dingtalk');
  const spec = await client.describeManifest(manifest);
  assert.ok(spec.queries.includes('message.media'));
  assert.ok(spec.actions['message.send'].content.includes('file'));
  await writeFile(policyFile, '{}');
  assert.deepEqual(await client.preflight(), { self: { id: dws.userOpenId } });
  assert.deepEqual(await client.describeManifest(manifest), spec);
  const replacement = new DingTalkClient({ dataDir }, registry);
  const stream = await replacement.describeManifest(manifest);
  assert.deepEqual(stream.queries, []);
  assert.deepEqual(stream.actions['message.send'].content, ['markdown']);
});

test('DWS auth uses the selected profile and the CLI authenticated status', async () => {
  const configDir = path.resolve('instance-data', 'dws-cli');
  const registry = { run: async (bin, args, options) => {
    assert.equal(bin, config.cliBin);
    assert.equal(options.env.DWS_CONFIG_DIR, configDir);
    assert.equal(options.env.DWS_KEYCHAIN_DIR, path.join(configDir, 'keychain'));
    assert.equal(options.env.DWS_AUDIT_DIR, path.join(configDir, 'audit'));
    assert.deepEqual(args, ['--profile', config.profile, 'auth', 'status', '--format', 'json']);
    return { code: 0, stdout: '{"authenticated":true}' };
  } };
  await checkDws(registry, { ...config, configDir });
  await assert.rejects(checkDws({ run: async () => ({ code: 0, stdout: '{"authenticated":false}' }) }, config), /unauthorized/);
});

test('DWS transport accepts idle groups and reports a sustained source failure', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const live = {
    bus: { pid: 42 }, source_state: { state: 'reconnecting' },
    consumers: [{ pid: 10, subscribe_id: 'expected' }],
  };
  const registry = { run: async (_bin, args) => {
    assert.deepEqual(args, ['--profile', config.profile, 'event', 'status', '--event', DWS_EVENT, '--format', 'json']);
    return { code: 0, stdout: JSON.stringify({ bus: { live } }) };
  } };
  const dws = new DwsSubscription(registry, config, { warn() {} }, () => {}, () => {});
  dws.children.set({ pid: 10 }, { subscription: { busPID: 42, id: 'expected' } });
  const failed = t.mock.method(dws, 'fail', () => {});
  await dws.checkTransport();
  t.mock.timers.tick(30_000);
  live.source_state.state = 'idle';
  await dws.checkTransport();
  t.mock.timers.tick(60_000);
  await dws.checkTransport();
  assert.equal(failed.mock.callCount(), 0);

  delete live.bus;
  await dws.checkTransport();
  t.mock.timers.tick(60_000);
  await dws.checkTransport();
  assert.equal(failed.mock.callCount(), 1);
});

test('DWS group events preserve replies and match Stream IDs when platform IDs match', () => {
  const quote = { conversation_id: group, message_id: 'quoted', sender_open_dingtalk_id: config.robotOpenId, content: 'prior response' };
  const event = normalizeDwsMessage({ ...fixture, quoted_message: quote }, { ...config, group });
  const stream = normalizeMessage({ data: JSON.stringify({
    conversationId: group, conversationType: '2', msgId: fixture.message_id, msgtype: 'text', createAt: fixture.event_time,
    chatbotCorpId: config.tenantId, senderId: 'member', text: { content: 'hello' },
  }) }, { botId: 'robot-code' });
  assert.equal(event.id, stream.id);
  assert.deepEqual(event.conversation, stream.conversation);
  assert.equal(parseMessageTarget(event.reply_route.input.message_id).group, group);
  assert.equal(parseMessageTarget(event.message.parent_id).group, group);
  assert.deepEqual(event.data, { quoted_sender_id: config.robotOpenId });
  assert.deepEqual(event.message.mentions, []);
  assert.equal(normalizeDwsMessage(fixture, { ...config, group: 'another' }), null);
  const unrelated = normalizeDwsMessage({ ...fixture, quoted_message: { ...quote, conversation_id: 'another' } }, { ...config, group });
  assert.equal(unrelated.message.parent_id, null);
});

test('DWS gate releases context on a direct event and stored ambient becomes context after a policy change', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-dws-'));
  const state = new DingTalkState(directory, config.profile);
  const received = [];
  const failures = [];
  const gate = new DingTalkGate(state, (key) => {
    const rows = state.pendingGroup(key);
    for (const { envelope } of rows) received.push(JSON.parse(envelope).id);
    state.deliveredMany(rows.map(({ seq }) => seq));
  }, (error) => failures.push(error.message));
  t.after(async () => { gate.stop(); state.close(); await rm(directory, { recursive: true, force: true }); });
  gate.stage({ id: 'context' }, group, 'context');
  gate.stage({ id: 'context' }, group, 'context');
  assert.deepEqual(received, []);
  gate.stage({ id: 'direct' }, group, 'direct');
  assert.deepEqual(received, ['context', 'direct']);
  state.stage({ id: 'waiting' }, group, 'ambient');
  state.reconcileGroup(group, { channel: 'dws', strategy: 'reply-only' });
  assert.equal(state.pendingGroup(group)[0].kind, 'context');
  state.reconcileGroup(group, { channel: 'stream', strategy: 'mention' });
  assert.deepEqual(state.pendingGroup(group), []);

  const query = t.mock.method(state, 'pendingGroup', () => { throw new Error('fixture journal unavailable'); });
  gate.stage({ id: 'recover-after-restart' }, group, 'direct');
  assert.deepEqual(failures, ['fixture journal unavailable']);
  query.mock.restore();
  assert.equal(state.pendingGroup(group).length, 1);
});

test('DWS pending messages survive a same-Profile restart and are discarded on Profile change', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = new DingTalkState(directory, config.profile);
  original.stage({ id: 'stream' });
  original.stage({ id: 'dws' }, group, 'ambient');
  original.close();

  const restarted = new DingTalkState(directory, config.profile);
  assert.equal(restarted.pendingGroup(group).length, 1);
  restarted.close();

  const rotated = new DingTalkState(directory, 'corp:new-user');
  try {
    assert.deepEqual(rotated.pendingGroup(group), []);
    assert.equal(rotated.pending().length, 1);
    assert.equal(rotated.stage({ id: 'dws' }, group, 'ambient'), true);
  } finally {
    rotated.close();
  }
});

test('DWS can use the personal identity in every visible group without starting robot Stream', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-personal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const userOpenId = 'personal-open-id';
  const groupPolicy = { dws: { ...config, allGroups: true, sendAs: 'user', userOpenId },
    groups: { disabled: { channel: 'off' } } };
  const policy = parsePolicy(groupPolicy);
  assert.equal(policy.stream, false);
  assert.equal(policy.route(group).strategy, 'ambient');
  assert.equal(policy.route('disabled').channel, 'off');
  assert.equal(policy.dws.selfOpenId, userOpenId);
  const event = normalizeDwsMessage({ ...fixture, type: DWS_ALL_GROUPS }, { ...policy.dws, group });
  assert.equal(parseMessageTarget(event.message.id).message, fixture.message_id);
  await writeFile(path.join(directory, 'dingtalk-policy.json'), JSON.stringify(groupPolicy));
  const calls = [];
  const bodies = [];
  const registry = { run: async (bin, args, options) => {
    calls.push(args);
    bodies.push(options.input);
    const data = args.includes('auth') ? { authenticated: true } :
      { deliveryStatus: 'delivered', openMessageId: 'a-dws-receipt' };
    return { code: 0, stdout: JSON.stringify(data) };
  } };
  const client = new DingTalkClient({ dataDir: directory }, registry, null);
  assert.deepEqual(await client.preflight(), { self: { id: userOpenId } });
  const reply = await client.replyMessage({ message_id: event.message.id, content: { text: 'reply' }, idempotency_key: 'core-reply-key' });
  assert.deepEqual(parseMessageTarget(reply.message_id), { group, message: 'a-dws-receipt' });
  assert.deepEqual(calls[1], ['--profile', config.profile, 'chat', '+messages-reply', '--as', 'user', '--group', group,
    '--message-id', fixture.message_id, '--content', '-', '--body-stdin', '--idempotency-key', 'core-reply-key', '--wait-delivery', '--yes', '--format', 'json']);
  await client.sendMessage({ chat_id: chatId(group), content: { text: '--help' }, idempotency_key: 'core-send-key' });
  assert.deepEqual(calls[2], ['--profile', config.profile, 'chat', '+messages-send', '--as', 'user', '--group', group,
    '--markdown', '-', '--body-stdin', '--idempotency-key', 'core-send-key', '--wait-delivery', '--yes', '--format', 'json']);
  await assert.rejects(client.sendMessage({ chat_id: chatId('disabled'), content: { text: 'blocked' } }), /disabled/);
  assert.equal(calls.length, 3);
  assert.deepEqual(bodies.slice(1), ['reply', '--help']);
});

test('DWS keeps same-group order around a pending send while another group can release', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-echo-'));
  const userOpenId = 'personal-open-id';
  const otherGroup = 'second-test-group';
  await writeFile(path.join(directory, 'dingtalk-policy.json'), JSON.stringify({
    defaultChannel: 'off', groups: {
      [group]: { channel: 'dws', strategy: 'ambient' }, [otherGroup]: { channel: 'dws', strategy: 'reply-only' },
    },
    dws: { ...config, sendAs: 'user', userOpenId },
  }));
  const receipt = Promise.withResolvers();
  const registry = { run: (_bin, args) => args.includes('auth')
    ? Promise.resolve({ code: 0, stdout: '{"authenticated":true}' }) : receipt.promise };
  t.mock.method(DwsSubscription.prototype, 'start', () => {});
  const warnings = [];
  const client = new DingTalkClient({ dataDir: directory }, registry, { warn: (event) => warnings.push(event) });
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }); });
  await client.preflight();
  const received = [];
  client.startSubscription((line) => received.push(JSON.parse(line).content.text), () => assert.fail('unexpected exit'));

  const sent = client.sendMessage({ chat_id: chatId(group), content: { text: 'agent' }, idempotency_key: 'key' });
  const own = client.receiveDws({ ...fixture, message_id: 'agent-id', sender_open_dingtalk_id: userOpenId, content: 'agent' }, group);
  const manual = client.receiveDws({ ...fixture, message_id: 'typed', sender_open_dingtalk_id: userOpenId, content: 'manual' }, group);
  const direct = client.receiveDws({ ...fixture, content: 'quoted', quoted_message: {
    conversation_id: group, message_id: 'agent-id', sender_open_dingtalk_id: userOpenId,
  } }, group);
  await client.receiveDws({ ...fixture, conversation_id: otherGroup, content: 'other group', quoted_message: {
    conversation_id: otherGroup, message_id: 'other-id', sender_open_dingtalk_id: userOpenId,
  } }, otherGroup);
  assert.deepEqual(received, ['other group']);
  receipt.resolve({ code: 0, stdout: '{"deliveryStatus":"delivered","openMessageId":"agent-id"}' });
  await Promise.all([sent, own, manual, direct]);
  assert.deepEqual(received, ['other group', 'manual', 'quoted']);

  t.mock.method(client.state, 'recordDwsSent', () => { throw new Error('fixture SQLite failure'); });
  t.mock.method(client.gate, 'sent', () => { throw new Error('fixture gate failure'); });
  const confirmed = await client.sendMessage({ chat_id: chatId(group), content: { text: 'confirmed' }, idempotency_key: 'another-key' });
  assert.equal(parseMessageTarget(confirmed.message_id).message, 'agent-id');
  assert.deepEqual(warnings, ['dingtalk_dws_record_send_failed', 'dingtalk_dws_gate_sent_failed']);
});

test('DWS reports an uncertain send without resubmitting it', async () => {
  let calls = 0;
  await assert.rejects(sendDws({ run: async () => {
    calls++;
    return { code: 0, stdout: '{"deliveryStatus":"unknown","openMessageId":"possible-send"}' };
  } }, config, { group, key: 'core-key', text: 'hello' }), /did not confirm/);
  assert.equal(calls, 1);
});

test('DWS file replies poll pending task without resending and deliver the same group snapshot', async () => {
  const dws = { ...config, sendAs: 'user', userOpenId: 'test-user' };
  const calls = [];
  const client = new DingTalkClient({}, { async run(bin, args, options) {
    calls.push({ bin, args, options });
    const payload = args[3] === '+messages-send' ? { sendReceipt: { openTaskId: 'file-task' } }
      : calls.length === 2 ? { result: { sendStatus: 'PENDING' }, readyForMessageActions: false }
        : { readyForMessageActions: true, messageRef: { openMessageId: 'file-receipt', openConversationId: group } };
    return { code: 0, stdout: JSON.stringify(payload) };
  } });
  client.policy = parsePolicy({ dws, groups: { [group]: { channel: 'dws', strategy: 'ambient' } } });
  const file = path.join(os.tmpdir(), 'core-snapshot', 'report.html');
  const original = normalizeDwsMessage(fixture, { group, tenantId: config.tenantId });
  const content = { type: 'file', path: file, name: 'report.html' };
  const result = await client.replyMessage({ message_id: original.message.id, content, idempotency_key: 'file-key' });
  assert.equal(parseMessageTarget(result.message_id).message, 'file-receipt');
  assert.deepEqual(calls[0].args.slice(2, 10),
    ['chat', '+messages-send', '--as', 'user', '--group', group, '--file', 'report.html']);
  assert.equal(calls[0].options.cwd, path.dirname(file));
  assert.equal(calls[0].options.input, undefined);
  assert.ok(!calls[0].args.includes('--message-id'));
  assert.ok(!calls[0].args.includes('--wait-delivery'));
  assert.deepEqual(calls[1].args.slice(3, 6), ['+messages-query-send-status', '--open-task-id', 'file-task']);
  await assert.rejects(client.sendMessage({ chat_id: chatId('stream'), content, idempotency_key: 'file-key' }),
    /requires a DWS group with sendAs=user/);
  assert.deepEqual(calls[2].args.slice(3, 6), ['+messages-query-send-status', '--open-task-id', 'file-task']);
  assert.equal(calls.length, 3);
  assert.equal(calls.filter(call => call.args[3] === '+messages-send').length, 1);
});

test('DWS proactive Markdown drops local images while a quoted reply stays literal', async () => {
  const bodies = [];
  const registry = { run: async (_bin, args, options) => {
    bodies.push({ args, body: options.input });
    return { code: 0, stdout: '{"deliveryStatus":"delivered","openMessageId":"sent-1"}' };
  } };
  assert.equal(markdownForDws('a ![图](./chart.png) b'), 'a 图 b');
  assert.equal(markdownForDws('![a](./x.png "标题")'), 'a');
  assert.equal(markdownForDws('![](./x.png)'), '');
  assert.equal(markdownForDws('![a](/workspace/x.png)'), 'a');
  assert.equal(markdownForDws('![r](https://example.com/a.png)'), '![r](https://example.com/a.png)');
  assert.equal(markdownForDws('![local](<./my chart.png>)'), 'local');
  const remote = '![r](<https://example.com/a.png>) ![m](mediaid:example) ![m](@example)';
  assert.equal(markdownForDws(remote), remote);
  await sendDws(registry, config, {
    group, key: 'core-send-key', text: '见 ![图](./chart.png) 和 ![r](https://example.com/a.png)',
  });
  assert.equal(bodies[0].args.includes('--markdown'), true);
  assert.equal(bodies[0].body, '见 图 和 ![r](https://example.com/a.png)');
  await sendDws(registry, config, { group, message: 'm-0', key: 'core-reply-key', text: '![x](./a.png)' });
  assert.equal(bodies[1].args.includes('--content'), true);
  assert.equal(bodies[1].body, '![x](./a.png)');
});

test('DWS logs the allGroups scope and unsupported content once', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-scope-'));
  const logged = [];
  const logger = {
    warn: (message, fields) => logged.push({ message, fields }),
    info: (message, fields) => logged.push({ message, fields }),
    debug: () => {},
  };
  await writeFile(path.join(directory, 'dingtalk-policy.json'), JSON.stringify({
    dws: { ...config, allGroups: true, sendAs: 'user', userOpenId: 'personal-open-id' },
  }));
  const registry = { run: async () => ({ code: 0, stdout: '{"authenticated":true}' }) };
  t.mock.method(DwsSubscription.prototype, 'start', () => {});
  const client = new DingTalkClient({ dataDir: directory }, registry, logger);
  t.after(async () => { await client.stop(); await rm(directory, { recursive: true, force: true }); });
  await client.preflight();
  client.startSubscription(() => {}, () => {});
  await client.stop();
  client.startSubscription(() => {}, () => {});
  const notices = logged.filter(({ message }) => message === 'dingtalk_dws_all_groups_enabled');
  assert.equal(notices.length, 1);
  assert.match(notices[0].fields.detail, /Unlisted visible groups/);
  assert.equal(Object.hasOwn(notices[0].fields, 'message'), false);
  const picture = { ...fixture, message_id: 'img-1', content: { media: 'picture' } };
  await client.receiveDws(picture, group);
  await client.receiveDws({ ...picture, message_id: 'img-2' }, group);
  await client.receiveDws({ ...picture, message_id: 'file-1', content: 42 }, group);
  const skipped = logged.filter(({ message }) => message === 'dingtalk_dws_content_skipped');
  assert.equal(skipped.length, 2);
  assert.deepEqual(skipped.map(({ fields }) => fields.content_type), ['object', 'number']);
  assert.match(skipped[0].fields.group, /^[a-f0-9]{12}$/);
});

test('DWS stop reaps a consumer that ignores graceful shutdown', async () => {
  const registry = new ProcessRegistry(undefined, { detached: false });
  const dws = new DwsSubscription(registry, config, {}, () => {}, () => {});
  const child = registry.register(spawn(process.execPath, ['-e',
    'process.on("SIGTERM", () => {}); process.stdin.resume(); setInterval(() => {}, 1000); console.log("ready")',
  ], { detached: registry.detached, stdio: ['pipe', 'pipe', 'pipe'] }));
  dws.children.set(child, {});
  await once(child.stdout, 'data');
  const closed = once(child, 'close');
  await dws.stop();
  await closed;
  assert.equal(registry.children.has(child), false);
});

test('DWS reports unconfirmed teardown when a descendant holds consumer output open', {
  skip: process.platform === 'win32' && 'the fixture reproduces inherited-pipe teardown on POSIX',
}, async (t) => {
  const registry = new ProcessRegistry(undefined, { detached: false });
  const failure = Promise.withResolvers();
  const dws = new DwsSubscription(registry, config, { warn() {} }, () => {},
    (exit, teardownFailed) => failure.resolve({ exit, teardownFailed }));
  const script = `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      { stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(child.pid);
    child.unref();
  `;
  const consumer = registry.register(spawn(process.execPath, ['-e', script],
    { detached: registry.detached, stdio: ['pipe', 'pipe', 'pipe'] }));
  const exited = once(consumer, 'exit');
  const closed = t.mock.fn();
  consumer.once('close', closed);
  const [chunk] = await once(consumer.stdout, 'data');
  const descendant = Number(chunk.toString().trim());
  t.after(() => {
    try { process.kill(descendant, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  await exited;
  assert.equal(closed.mock.callCount(), 0);
  dws.children.set(consumer, {});
  dws.fail('fixture consumer failed');
  const { exit, teardownFailed } = await failure.promise;
  assert.equal(teardownFailed, true);
  assert.match(exit.stderr, /did not close before the stop deadline/);
  await assert.rejects(dws.stop(), /did not close before the stop deadline/);
});

test('DWS reports a post-stage pruning failure and resumes the unchanged journal after restart', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-recover-stage-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const state = new DingTalkState(directory, config.profile);
  const failed = t.mock.fn();
  const released = t.mock.fn();
  const gate = new DingTalkGate(state, released, failed);
  const prune = t.mock.method(state, 'pruneContext', () => { throw new Error('fixture prune failed'); });
  gate.stage({ id: 'saved' }, group, 'direct');
  gate.stage({ id: 'saved' }, group, 'direct');
  assert.equal(state.pendingGroup(group).length, 1);
  assert.equal(released.mock.callCount(), 0);
  assert.equal(failed.mock.callCount(), 1);
  prune.mock.restore();
  gate.stop();
  state.close();

  const restored = new DingTalkState(directory, config.profile);
  const restartedGate = new DingTalkGate(restored, (key) => {
    restored.deliveredMany(restored.pendingGroup(key).map(({ seq }) => seq));
    released(key);
  }, (error) => assert.fail(error));
  try {
    restartedGate.resume();
    assert.deepEqual(released.mock.calls.map(({ arguments: args }) => args), [[group]]);
    assert.deepEqual(restored.pendingGroup(group), []);
  } finally {
    restartedGate.stop();
    restored.close();
  }
});

test('DWS pruning bounds context while preserving pending work', async t => {
  const cases = [
    {
      name: 'keeps newest 30 lines',
      stage(state) {
        for (let i = 0; i < 32; i++) state.stage({ id: 'keep-' + i }, group, 'context');
      },
      cutoff: () => Date.now() - 6 * 60 * 60 * 1000,
      target: group,
      expected: Array.from({ length: 30 }, (_, i) => 'keep-' + (i + 2)),
    },
    {
      name: 'expires inactive context but preserves pending work',
      stage(state, t) {
        t.mock.timers.enable({ apis: ['Date'], now: 10 });
        state.stage({ id: 'expired-context' }, 'inactive-group', 'context');
        state.stage({ id: 'pending-work' }, 'inactive-group', 'ambient');
        t.mock.timers.tick(100);
        state.stage({ id: 'recent-context' }, 'inactive-group', 'context');
      },
      cutoff: () => 50,
      target: 'inactive-group',
      expected: ['pending-work', 'recent-context'],
    },
  ];
  for (const fixture of cases) await t.test(fixture.name, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-prune-'));
    const state = new DingTalkState(directory, config.profile);
    t.after(async () => { state.close(); await rm(directory, { recursive: true, force: true }); });
    fixture.stage(state, t);
    state.pruneContext(fixture.target, fixture.cutoff(), 30);
    assert.deepEqual(state.pendingGroup(fixture.target).map(({ envelope }) => JSON.parse(envelope).id), fixture.expected);
  });
});

test('DWS mixed-mode failures log one degradation and recovery', () => {
  const statuses = [];
  const client = new DingTalkClient({}, {}, {
    warn: (status, detail) => statuses.push({ status, ...detail }),
    info: (status, detail) => statuses.push({ status, ...detail }),
  });
  client.noteDwsFailure();
  client.noteDwsFailure();
  assert.equal(statuses.length, 0);
  client.noteDwsFailure();
  client.noteDwsFailure();
  assert.deepEqual(statuses, [{ status: 'dingtalk_dws_transport_degraded', failures: 3 }]);
  client.noteDwsHealthy();
  client.noteDwsHealthy();
  assert.deepEqual(statuses[1], { status: 'dingtalk_dws_transport_recovered', failures: 4 });
  assert.equal(statuses.length, 2);
  client.noteDwsFailure();
  assert.equal(statuses.length, 2);
});

test('DWS shutdown attempts targeted event stop before terminating a consumer', async (t) => {
  const registry = new ProcessRegistry(undefined, { detached: false });
  const calls = [];
  t.mock.method(registry, 'run', async (bin, args) => {
    calls.push({ bin, args });
    return { code: 0, stdout: '{}' };
  });
  const dws = new DwsSubscription(registry, config, {}, () => {}, () => {});
  const child = registry.register(spawn(process.execPath, ['-e',
    'process.stdin.resume(); console.log("ready")',
  ], { detached: registry.detached, stdio: ['pipe', 'pipe', 'pipe'] }));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await once(child.stdout, 'data');
  dws.children.set(child, { subscription: { id: 'known-subscription' } });
  await dws.stop();
  assert.deepEqual(calls, [{ bin: config.cliBin,
    args: ['--profile', config.profile, 'event', 'stop', 'known-subscription', '--yes'] }]);
});

test('DingTalk policy rejects duplicate JSON keys and unknown route fields', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dws-policy-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await writeFile(path.join(dataDir, 'dingtalk-policy.json'), '{"groups":{"g":{"channel":"off","channel":"stream","strategy":"mention"}}}');
  await assert.rejects(loadPolicy(dataDir), /duplicate JSON key: channel/);
  assert.throws(() => parsePolicy({ groups: { g: { channel: 'off', typo: true } } }), /unknown route field/);
});

test('DWS group pagination applies policy and name filters before stopping at the limit', async () => {
  const calls = [];
  const client = new DingTalkClient({}, { async run(_bin, args) {
    calls.push(args);
    const groups = args.includes('--cursor') ? [{ conversationId: group, name: 'Team' }]
      : [{ conversationId: 'disabled', name: 'Team' }, { conversationId: 'other', name: 'Unrelated' }];
    return { code: 0, stdout: JSON.stringify({ groups, hasMore: true, nextCursor: args.includes('--cursor') ? '2' : '1' }) };
  } });
  client.policy = parsePolicy({ dws: { ...config, allGroups: true }, groups: { disabled: { channel: 'off' } } });
  const result = await client.listChats({ query: 'Team', limit: 1 });
  assert.deepEqual(result.chats.map(chat => chat.chat_id), [chatId(group)]);
  assert.equal(result.has_more, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][calls[1].indexOf('--cursor') + 1], '1');
});

test('DWS member pagination continues past one user page without fetching bots twice', async () => {
  const calls = [];
  const client = new DingTalkClient({}, { async run(_bin, args) {
    calls.push(args);
    const next = args.includes('--cursor');
    const users = [{ openDingtalkId: next ? 'user-2' : 'user-1', name: next ? 'Second' : 'First' }];
    return { code: 0, stdout: JSON.stringify({ conversationId: group, users,
      ...(next ? {} : { bots: [{ openDingtalkId: 'bot-1', name: 'Bot' }] }),
      hasMore: !next, complete: next, nextCursor: next ? undefined : '1' }) };
  } });
  client.policy = parsePolicy({ dws: config, groups: { [group]: { channel: 'dws', strategy: 'ambient' } } });
  const result = await client.listChatMembers(chatId(group), { limit: 3 });
  assert.deepEqual(result.members.map(member => member.user_id), ['user-1', 'user-2', 'bot-1']);
  assert.equal(result.has_more, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][calls[1].indexOf('--member-types') + 1], 'user');
});
