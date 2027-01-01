// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { checkDws, DWS_ALL_GROUPS, DWS_EVENT, DwsSubscription, markdownForDws, sendDws, sendDwsDirect } from '../src/dingtalk/dws.mjs';
import { chatId, messageId, normalizeDwsMessage, normalizeMessage, parseMessageTarget } from '../src/dingtalk/events.mjs';
import { loadPolicy, parsePolicy } from '../src/dingtalk/policy.mjs';
import { DingTalkClient } from '../src/dingtalk/client.mjs';
import { directChatId, directMessageId, normalizeDirectMessage, parseDirectMessageTarget } from '../src/dingtalk/direct.mjs';
import { DingTalkState } from '../src/dingtalk/state.mjs';
import { DatabaseSync } from 'node:sqlite';
import { pruneDwsMedia } from '../src/dingtalk/media.mjs';
import { ProcessRegistry } from '../src/process-utils.mjs';
import { spawn } from '../src/platform/index.mjs';
import { ConnectorManager } from '../src/connectors/process.mjs';
import { normalizeEvent } from '../src/event.mjs';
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
  assert.ok(followUp.content.text.includes(`Quoted [file name="paper.pdf" message_id=${file.message.id}]`));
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
  client.policy = parsePolicy({ dws: config, groups: { [group]: { channel: 'dws' } } });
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
    groups: { [group]: { channel: 'dws' }, disabled: { channel: 'off' } } });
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
  const policy = parsePolicy({ dws: config, groups: { [group]: { channel: 'dws' }, disabled: { channel: 'off' }, quoted: { channel: 'dws' } } });
  assert.deepEqual(policy.dwsGroups, [group, 'quoted']);
  assert.deepEqual(policy.route('quoted'), { channel: 'dws' });
  assert.equal(policy.route('legacy').channel, 'stream');
  assert.equal(policy.route('disabled').channel, 'off');
  assert.throws(() => parsePolicy({ defaultChannel: 'off' }), /requires an enabled/);
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: ['stream'] } } }), /Invalid DingTalk group route/);
  assert.throws(() => parsePolicy({ groups: { invalid: { channel: 'ambient' } } }), /Invalid DingTalk group route/);
});

test('DingTalk policy refuses a route strategy written by hand after the migration', () => {
  assert.throws(() => parsePolicy({ dws: config, groups: { [group]: { channel: 'dws', strategy: 'reply-only' } } }),
    /Invalid DingTalk group route: expected \{ "channel": "stream" \| "dws" \| "off" \}/);
  assert.equal(parsePolicy({ dws: { ...config, allGroups: true } }).route(group).channel, 'dws');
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
  // Quoting the agent's own message addresses it; the Core cannot see that.
  assert.deepEqual(event.data, { addressed: true });
  assert.deepEqual(event.message.mentions, []);
  assert.equal(normalizeDwsMessage(fixture, { ...config, group: 'another' }), null);
  const unrelated = normalizeDwsMessage({ ...fixture, quoted_message: { ...quote, conversation_id: 'another' } }, { ...config, group });
  assert.equal(unrelated.message.parent_id, null);
  assert.deepEqual(unrelated.data, {});
  const other = normalizeDwsMessage({ ...fixture, quoted_message: { ...quote, sender_open_dingtalk_id: 'member' } }, { ...config, group });
  assert.deepEqual(other.data, {});
});

test('DWS rows an earlier version left pending are dropped at open; Stream rows stay', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-old-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(path.join(directory, 'dingtalk'));
  const old = new DatabaseSync(path.join(directory, 'dingtalk', 'state.sqlite3'));
  old.exec(`CREATE TABLE pending (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
    envelope TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'stream');
    INSERT INTO pending (event_id, envelope, kind) VALUES ('a', '{"id":"a"}', 'stream'), ('b', '{"id":"b"}', 'context'),
      ('c', '{"id":"c"}', 'dws');`);
  old.close();
  const state = new DingTalkState(directory, config.profile);
  try {
    state.stage({ id: 'd' });
    assert.deepEqual(state.pending().map(({ envelope }) => JSON.parse(envelope).id), ['a', 'd']);
  } finally {
    state.close();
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
  assert.equal(policy.route(group).channel, 'dws');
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

test('DWS emits every line at once, keeping same-group order around a pending send', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-echo-'));
  const userOpenId = 'personal-open-id';
  const otherGroup = 'second-test-group';
  await writeFile(path.join(directory, 'dingtalk-policy.json'), JSON.stringify({
    defaultChannel: 'off', groups: {
      [group]: { channel: 'dws' }, [otherGroup]: { channel: 'dws' },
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
  client.startSubscription((line) => {
    const { content, data } = JSON.parse(line);
    received.push(Object.keys(data).length ? [content.text, data] : content.text);
  }, () => assert.fail('unexpected exit'));

  const sent = client.sendMessage({ chat_id: chatId(group), content: { text: 'agent' }, idempotency_key: 'key' });
  const own = client.receiveDws({ ...fixture, message_id: 'agent-id', sender_open_dingtalk_id: userOpenId, content: 'agent' }, group);
  const manual = client.receiveDws({ ...fixture, message_id: 'typed', sender_open_dingtalk_id: userOpenId, content: 'manual' }, group);
  const direct = client.receiveDws({ ...fixture, content: 'quoted', quoted_message: {
    conversation_id: group, message_id: 'agent-id', sender_open_dingtalk_id: userOpenId,
  } }, group);
  await client.receiveDws({ ...fixture, conversation_id: otherGroup, content: 'other group' }, otherGroup);
  assert.deepEqual(received, ['other group']);
  receipt.resolve({ code: 0, stdout: '{"deliveryStatus":"delivered","openMessageId":"agent-id"}' });
  await Promise.all([sent, own, manual, direct]);
  // The echo of the agent's send is dropped; the user's own typing is context
  // only, and a quote of the agent's message is addressed to it.
  assert.deepEqual(received, ['other group', ['manual', { context_only: true }], ['quoted', { addressed: true }]]);
  assert.equal(client.state.pending().length, 0);

  t.mock.method(client.state, 'recordDwsSent', () => { throw new Error('fixture SQLite failure'); });
  const confirmed = await client.sendMessage({ chat_id: chatId(group), content: { text: 'confirmed' }, idempotency_key: 'another-key' });
  assert.equal(parseMessageTarget(confirmed.message_id).message, 'agent-id');
  assert.deepEqual(warnings, ['dingtalk_dws_record_send_failed']);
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
  client.policy = parsePolicy({ dws, groups: { [group]: { channel: 'dws' } } });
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
  assert.throws(() => parsePolicy({ groups: { g: { channel: 'off', typo: true } } }), /Invalid DingTalk group route/);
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
  client.policy = parsePolicy({ dws: config, groups: { [group]: { channel: 'dws' } } });
  const result = await client.listChatMembers(chatId(group), { limit: 3 });
  assert.deepEqual(result.members.map(member => member.user_id), ['user-1', 'user-2', 'bot-1']);
  assert.equal(result.has_more, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][calls[1].indexOf('--member-types') + 1], 'user');
});

test('DWS all-groups private mode refuses unbound or overlapping private routes', () => {
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'own', directPeerOpenId: 'peer' };
  assert.throws(() => parsePolicy({ dws }), /requires an explicit directConversationId/);
  assert.throws(() => parsePolicy({ dws: { ...dws, allGroups: false },
    groups: { [group]: { channel: 'dws' } } }), /requires an explicit directConversationId/);
  assert.throws(() => parsePolicy({ dws: { ...dws, directConversationId: group },
    groups: { [group]: { channel: 'dws' } } }), /absent from group routes/);
  const policy = parsePolicy({ dws: { ...dws, directConversationId: 'one-private-chat' } });
  assert.equal(policy.route(group).channel, 'dws');
  assert.equal(policy.route('one-private-chat').channel, 'off');
});

test('DWS startup validates direct binding IDs without tightening group-only policy', () => {
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'own',
    directPeerOpenId: 'peer', directConversationId: 'one-private-chat' };
  for (const [field, value] of [
    ['tenantId', 'corp invalid'], ['userOpenId', 'sender invalid'],
    ['directPeerOpenId', 'peer invalid'], ['directConversationId', 'chat invalid'],
    ['directPeerOpenId', dws.userOpenId],
  ]) {
    assert.throws(() => parsePolicy({ dws: { ...dws, [field]: value } }), /requires valid route IDs/);
  }
  assert.doesNotThrow(() => parsePolicy({ dws: {
    ...config, allGroups: true, sendAs: 'user', tenantId: 'corp legacy', userOpenId: 'sender legacy',
  } }));
});

test('DWS group and bound private subscriptions coexist without crossing delivery routes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-dual-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'own',
    directPeerOpenId: 'peer', directConversationId: 'one-private-chat' };
  const client = new DingTalkClient({ dataDir: directory, dryRun: true }, {}, { warn() {}, info() {} });
  client.policy = parsePolicy({ dws });
  let groupListener, privateListener;
  t.mock.method(DwsSubscription.prototype, 'start', function () {
    assert.equal(this.config.allGroups, true);
    groupListener = this.onEvent;
  });
  t.mock.method(DwsSubscription.prototype, 'startDirect', function (peer) {
    assert.equal(peer, 'peer');
    privateListener = (raw) => this.onEvent(raw, null, 'direct-source');
  });
  t.mock.getter(DwsSubscription.prototype, 'ready', () => true);
  const seen = [];
  client.startSubscription(line => seen.push(JSON.parse(line)), () => {});
  try {
    const dm = { type: 'user_im_message_receive_o2o', conversation_id: 'one-private-chat',
      sender_open_dingtalk_id: 'peer', message_id: 'incoming', content: 'private fixture', event_time: Date.now() };
    privateListener({ ...dm, sender_open_dingtalk_id: 'other' });
    privateListener({ ...dm, conversation_id: 'other-private-chat' });
    privateListener({ ...dm, type: DWS_ALL_GROUPS });
    await groupListener(dm, dm.conversation_id);
    await groupListener({ ...fixture, type: DWS_ALL_GROUPS, content: 'group fixture' }, group);
    privateListener(dm);
    assert.deepEqual(seen.map(x => [x.conversation.type, x.conversation.id]), [
      ['group', chatId(group)], ['p2p', directChatId(dm.conversation_id)],
    ]);
    const content = { type: 'markdown', text: 'answer' };
    assert.deepEqual(await client.replyMessage({ message_id: seen[1].message.id, content }), {
      dry_run: true, chat_id: directChatId(dm.conversation_id),
    });
    await assert.rejects(client.replyMessage({ message_id: directMessageId('other-private-chat', 'incoming'),
      content }), /private reply is not allowed/);
    await assert.rejects(client.sendMessage({ chat_id: chatId(dm.conversation_id), content }), /group is disabled/);
  } finally { await client.stop(); }
});

test('DingTalk escalates a private listener cleanup failure to the existing supervisor', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-direct-failure-'));
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'own',
    directPeerOpenId: 'peer', directConversationId: 'one-private-chat' };
  const client = new DingTalkClient({ dataDir: directory }, {}, { warn() {}, info() {} });
  t.after(async () => {
    try { await client.stop(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  client.policy = parsePolicy({ dws });
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  const startDirect = t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  const onUnexpectedExit = t.mock.fn();
  client.startSubscription(() => {}, onUnexpectedExit);

  const exit = { code: 1, stderr: 'private listener exited' };
  client.directDws.onFailure(exit, true);
  assert.equal(client.directRetry, undefined);
  assert.ok(client.stopping);
  await client.stopping;
  assert.deepEqual(onUnexpectedExit.mock.calls.map(call => call.arguments), [[exit]]);
  assert.equal(client.directDws, null);
  assert.equal(client.dws, null);
  assert.equal(startDirect.mock.callCount(), 1);
});

test('DingTalk private replies omit only the exact leading card intent line', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-direct-intent-'));
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'own',
    directPeerOpenId: 'peer', directConversationId: 'one-private-chat' };
  const inputs = [];
  const registry = { async run(_bin, args, { input }) {
    assert.ok(args.includes('+messages-send'));
    inputs.push(input);
    return { code: 0, stdout: JSON.stringify({ deliveryStatus: 'delivered',
      openMessageId: 'receipt', openConversationId: dws.directConversationId }) };
  } };
  const client = new DingTalkClient({ dataDir: directory }, registry, { warn() {}, info() {} });
  t.after(async () => {
    try { await client.stop(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  client.policy = parsePolicy({ dws });
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  t.mock.getter(DwsSubscription.prototype, 'ready', () => true);
  const inbound = [];
  client.startSubscription(line => inbound.push(JSON.parse(line)));
  client.directDws.onEvent({ type: 'user_im_message_receive_o2o', conversation_id: dws.directConversationId,
    sender_open_dingtalk_id: dws.directPeerOpenId, message_id: 'incoming', content: 'fixture',
    event_time: Date.now() }, null, 'direct-source');

  const marker = '<!-- dingtalk:card -->';
  const cases = [marker + '\nanswer', marker + '\r\nanswer', 'answer\n' + marker, '<!-- note -->\nanswer'];
  for (const [index, text] of cases.entries()) {
    await client.replyMessage({ message_id: inbound[0].message.id, content: { type: 'markdown', text },
      idempotency_key: 'fixture-' + index });
  }
  assert.deepEqual(inputs, ['answer', 'answer', cases[2], cases[3]]);
});

test('DWS holds early direct events until ready and drains them in arrival order', async () => {
  const fake = new EventEmitter();
  fake.stdout = new PassThrough();
  fake.stderr = new PassThrough();
  fake.stdin = new PassThrough();
  fake.exitCode = null;
  fake.stdin.once('finish', () => { fake.exitCode = 0; fake.emit('close'); });
  const events = [];
  // DWS process notifications are simulated with streams; the harmless local
  // node invocation is reaped normally and no DingTalk command is performed.
  const registry = { register() { return fake; }, async run() { return { code: 0, stdout: '{}' }; } };
  const conf = { ...config, cliBin: process.execPath, sendAs: 'user', directPeerOpenId: 'peer' };
  const sub = new DwsSubscription(registry, conf, { info() {}, warn() {} },
    (raw) => events.push(raw.id), () => {});
  sub.startDirect('peer');
  try {
    fake.stdout.write('{"id":1}\n{"id":2}\n');
    assert.deepEqual(events, []);
    assert.equal(sub.ready, false);
    fake.stderr.write('[event] ready event_key=user_im_message_receive_o2o fixture bus_pid=1 subscribe_id=fixture\n');
    fake.stdout.write('{"id":3}\n');
    assert.deepEqual(events, [1, 2, 3]);
    assert.equal(sub.ready, true);
  } finally { await sub.stop(); }
  assert.equal(sub.ready, false);
});

test('DWS direct confirmation consumes the remaining send budget', async t => {
  const now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now + elapsed);
  const route = { conversationId: 'private', peerOpenId: 'peer', selfOpenId: 'self', tenantId: 'corp' };
  const conf = { ...config, ...route, directPeerOpenId: 'peer', directConversationId: 'private', sendAs: 'user' };
  const calls = [];
  let sendCost = 600;
  const registry = { async run(_bin, args, { timeoutMs }) {
    calls.push(timeoutMs);
    if (args.includes('+messages-send')) {
      elapsed += sendCost;
      return { code: 0, stdout: JSON.stringify({ deliveryStatus: 'delivered', openMessageId: 'receipt' }) };
    }
    return { code: 0, stdout: JSON.stringify({ result: { messages: [{
      openMessageId: 'receipt', openConversationId: 'private', senderOpenDingTalkId: 'self',
    }] } }) };
  } };
  const opts = { route, text: 'reply', key: 'fixture', timeoutMs: 1000 };
  await assert.rejects(sendDwsDirect(registry, { ...conf, directConversationId: 'other' }, opts),
    /private route is not authorized/);
  assert.equal(calls.length, 0);
  assert.equal(await sendDwsDirect(registry, conf, opts), 'receipt');
  assert.deepEqual(calls, [1000, 400]);
  sendCost = 1000;
  await assert.rejects(sendDwsDirect(registry, conf, opts), /before the deadline/);
  assert.deepEqual(calls, [1000, 400, 1000]);
});


test('DingTalk stop reports private subscription teardown failures as well as group failures', async () => {
  const client = new DingTalkClient({}, {}, { warn() {}, info() {} });
  const failures = [new Error('private fixture stop failed'), new Error('group fixture stop failed')];
  client.directDws = { async stop() { throw failures[0]; } };
  await assert.rejects(client.close(), error => error === failures[0]);
  client.directDws = { async stop() { throw failures[0]; } };
  client.dws = { async stop() { throw failures[1]; } };
  await assert.rejects(client.close(), error => error instanceof AggregateError &&
    error.errors.length === 2 && failures.every(reason => error.errors.includes(reason)));
});

test('DingTalk restores only exact verified private receipts after restarting the same binding', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-private-restore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const original = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'self',
    directPeerOpenId: 'peer', directConversationId: 'private-chat' };
  const received = { type: 'user_im_message_receive_o2o', conversation_id: 'private-chat', sender_open_dingtalk_id: 'peer',
    message_id: 'received', content: 'fixture', event_time: Date.now() };
  let ready = true;
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  t.mock.getter(DwsSubscription.prototype, 'ready', () => ready);
  const delivered = [];
  const create = (dws) => {
    const client = new DingTalkClient({ dataDir: directory, dryRun: true }, {}, { info() {}, warn() {} });
    client.policy = parsePolicy({ dws });
    client.startSubscription(line => delivered.push(JSON.parse(line)));
    return client;
  };
  const reply = (client, message = 'received') => client.replyMessage({
    message_id: directMessageId('private-chat', message), content: { type:'markdown', text: 'fixture reply' },
  });
  let client = create(original);
  try {
    client.directDws.onEvent({ ...received, message_id: 'wrong-sender', sender_open_dingtalk_id: 'stranger' }, null, 'direct-source');
    client.directDws.onEvent({ ...received, message_id: 'no-subscription' });
    client.directDws.onEvent(received, null, 'direct-source');
    assert.equal(delivered.length, 1);
    assert.equal((await reply(client)).dry_run, true);
    await assert.rejects(reply(client, 'wrong-sender'), /private reply is not allowed/);
    await assert.rejects(reply(client, 'no-subscription'), /private reply is not allowed/);
  } finally { await client.stop(); }
  client = create(original);
  try {
    ready = false;
    await assert.rejects(reply(client), /private subscription is not ready/);
    await assert.rejects(reply(client, 'guessed'), /private reply is not allowed/);
    ready = true;
    assert.equal((await reply(client)).dry_run, true);
    await assert.rejects(reply(client, 'guessed'), /private reply is not allowed/);
  } finally { await client.stop(); }
  // Another bound peer in the same conversation invalidates the old proof,
  // even if the original configuration is restored later.
  client = create({ ...original, directPeerOpenId: 'other-peer' });
  try { await assert.rejects(reply(client), /private reply is not allowed/); } finally { await client.stop(); }
  client = create(original);
  try { await assert.rejects(reply(client), /private reply is not allowed/); } finally { await client.stop(); }
});

test('owner recognition is opt-in, private to one binding, and paired with a verified outbound address', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-owner-'));
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'self',
    directPeerOpenId: 'peer', directConversationId: 'private-chat' };
  const calls = [];
  const registry = { async run(_bin, args, opts) {
    if (args.includes('status')) return { code: 0, stdout: '{"authenticated":true}' };
    calls.push({ args, input: opts.input });
    return { code: 0, stdout: JSON.stringify({ deliveryStatus: 'delivered',
      openConversationId: dws.directConversationId, openMessageId: 'receipt' }) };
  } };
  const client = new DingTalkClient({ dataDir: directory }, registry, { warn() {}, info() {} });
  t.after(async () => {
    try { await client.stop(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  client.policy = parsePolicy({ dws });
  assert.equal((await client.preflight()).owner, undefined);
  assert.throws(() => parsePolicy({ dws: { ...config, directPeerIsOwner: true } }), /bound private route/);
  assert.throws(() => parsePolicy({ dws: { ...dws, directPeerIsOwner: 'true' } }), /boolean/);
  client.policy = parsePolicy({ dws: { ...dws, directPeerIsOwner: true } });
  const { owner } = await client.preflight();
  const manager = new ConnectorManager({ connectors: [] }, null, null);
  manager.connectors.set('dingtalk', { owner });
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  t.mock.getter(DwsSubscription.prototype, 'ready', () => true);
  const seen = [];
  client.startSubscription(line => seen.push(normalizeEvent(JSON.parse(line))));
  const content = { type: 'markdown', text: 'owner notice' };
  const notify = (target = owner.target, body = content) => client.sendMessage({
    ...target, content: body, idempotency_key: 'fixture-notice' });
  await assert.rejects(notify(), /recent bound private message/);

  const dm = { type: 'user_im_message_receive_o2o', conversation_id: dws.directConversationId,
    sender_open_dingtalk_id: 'peer', message_id: 'incoming', content: 'fixture', event_time: Date.now() };
  const incoming = raw => client.directDws.onEvent(raw, null, 'verified-subscription');
  incoming({ ...dm, conversation_id: 'different-chat' });
  incoming({ ...dm, sender_open_dingtalk_id: 'different-peer' });
  incoming({ ...dm, tenant_id: 'different-tenant' });
  assert.equal(seen.length, 0);
  incoming(dm);
  await client.receiveDws({ ...fixture, sender_open_dingtalk_id: 'peer' }, group);
  assert.deepEqual(seen.map(event => [event.chatType, manager.isOwner(event)]), [['p2p', true], ['group', false]]);
  assert.equal(seen[0].chatId, directChatId(dws.directConversationId));
  assert.equal(seen[1].senderId, 'peer');
  await assert.rejects(notify({ user_id: 'peer' }), /not authorized/);
  await assert.rejects(notify({ ...owner.target, chat_id: chatId(group) }), /not authorized/);
  await assert.rejects(notify(owner.target, { type: 'file', path: 'unused' }), /Markdown text only/);
  await assert.rejects(client.getMedia({ message_id: seen[0].messageId }), /private media/);
  assert.equal(calls.length, 0);
  assert.equal((await notify()).chat_id, seen[0].chatId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[calls[0].args.indexOf('--open-dingtalk-id') + 1], 'peer');
  assert.equal(calls[0].input, content.text);

  // A persisted old target cannot be reused after revocation or a tenant change.
  for (const changes of [{ directPeerIsOwner: false }, { tenantId: 'another-tenant' }]) {
    client.policy = parsePolicy({ dws: { ...dws, directPeerIsOwner: true, ...changes } });
    await assert.rejects(notify(), /not authorized/);
  }
  assert.equal(calls.length, 1);
});

test('raw group actors and staged Stream rows cannot occupy the internal owner namespace', () => {
  const ownerActor = '~dingtalk-owner:reserved-fixture';
  const groupEvent = normalizeDwsMessage(fixture, { group, ...config });
  assert.equal(normalizeDwsMessage({ ...fixture, sender_open_dingtalk_id: ownerActor }, { group, ...config }), null);
  const stream = { conversationId: group, conversationType: '2', msgId: 'fixture', msgtype: 'text',
    createAt: fixture.event_time, text: { content: 'hello' } };
  for (const field of ['senderStaffId', 'senderId']) {
    assert.equal(normalizeMessage({ data: JSON.stringify({ ...stream, [field]: ownerActor }) }, { botId: 'bot' }), null);
  }
  const client = new DingTalkClient({}, {}, {});
  client.policy = parsePolicy({});
  const rows = [ownerActor, 'ordinary-user'].map((id, seq) => ({ seq,
    envelope: JSON.stringify({ ...groupEvent, actor: { type: 'user', id } }) }));
  client.state = { pending: () => rows, deliveredMany: seqs => rows.splice(0, seqs.length) };
  const delivered = [];
  client.onLine = line => delivered.push(JSON.parse(line).actor.id);
  client.drain();
  assert.deepEqual(delivered, ['ordinary-user']);
});

test('ignored raw peers cannot dispatch a DingTalk private event or create or reuse a direct receipt', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-dingtalk-ignore-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const env = 'OV_SUPERAGENT_IGNORED_SENDER_IDS';
  const original = process.env[env];
  t.after(() => { if (original === undefined) delete process.env[env]; else process.env[env] = original; });
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'self',
    directPeerOpenId: 'peer', directConversationId: 'private-chat', directPeerIsOwner: true };
  const routeInput = { message_id: directMessageId(dws.directConversationId, 'first'),
    content: { type: 'markdown', text: 'fixture' }, idempotency_key: 'fixture' };
  const registry = { async run(_bin, args) {
    assert.ok(args.includes('status'), 'must not attempt delivery');
    return { code: 0, stdout: '{"authenticated":true}' };
  } };
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  t.mock.getter(DwsSubscription.prototype, 'ready', () => true);
  async function create(csv) {
    process.env[env] = csv;
    const client = new DingTalkClient({ dataDir: directory }, registry, { warn() {}, info() {} });
    client.policy = parsePolicy({ dws });
    const { owner } = await client.preflight();
    const seen = [];
    client.startSubscription(line => seen.push(JSON.parse(line)));
    return { client, owner, seen, receive: message_id => client.directDws.onEvent({
      type: 'user_im_message_receive_o2o', conversation_id: dws.directConversationId,
      sender_open_dingtalk_id: 'peer', message_id, content: 'fixture', event_time: Date.now(),
    }, null, 'verified-subscription') };
  }
  let context = await create('peer-other,,');
  try {
    context.receive('first');
    assert.equal(context.seen.length, 1, 'prefix must not match');
  } finally { await context.client.stop(); }
  context = await create(' other, , peer ,');
  try {
    context.receive('second');
    assert.equal(context.seen.length, 0);
    assert.equal(context.client.state.hasDirectInbound(context.client.directRoute(),
      directMessageId(dws.directConversationId, 'second')), false);
    await assert.rejects(context.client.replyMessage(routeInput), /private reply is not allowed/);
    await assert.rejects(context.client.sendMessage({ ...routeInput, ...context.owner.target }), /not authorized/);
  } finally { await context.client.stop(); }
});

test('DingTalk direct reply target parsing requires canonical base64url IDs', () => {
  assert.deepEqual(parseDirectMessageTarget(directMessageId('a', 'b')), { conversationId: 'a', message: 'b' });
  for (const id of ['dtp_YR.Yg', 'dtp_YQ.Yg=', 'dtp_YQ.Cg', 'dtp_YQ.Yg.extra']) {
    assert.throws(() => parseDirectMessageTarget(id), /Invalid DingTalk private message ID/);
  }
});

test('DingTalk bound private input validates timestamp in milliseconds and text size in UTF-8 bytes', () => {
  const now = 1_796_000_000_000;
  const route = { peerOpenId: 'peer', selfOpenId: 'self', tenantId: 'corp', conversationId: 'private-chat' };
  const raw = { type: 'user_im_message_receive_o2o', sender_open_dingtalk_id: 'peer',
    conversation_id: route.conversationId, message_id: 'fixture', content: 'fixture' };
  for (const event_time of [now - 300_001, now + 60_001, now / 1000, now - 0.5, String(now)]) {
    assert.equal(normalizeDirectMessage({ ...raw, event_time }, route, now), null);
  }
  for (const event_time of [now - 300_000, now + 60_000]) {
    assert.ok(normalizeDirectMessage({ ...raw, event_time }, route, now));
  }
  assert.ok(normalizeDirectMessage({ ...raw, timestamp: now, content: '啊'.repeat(5461) + 'a' }, route, now));
  assert.equal(normalizeDirectMessage({ ...raw, timestamp: now, content: '啊'.repeat(5461) + 'aa' }, route, now), null);
});

test('message.send only delivers Markdown to the exact opted-in private chat after a verified inbound', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-ding-private-send-'));
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'self',
    directPeerOpenId: 'peer', directConversationId: 'private-chat', directPeerIsOwner: true };
  const calls = [];
  const registry = { async run(_bin, args, opts) {
    calls.push({ args, input: opts.input });
    return { code: 0, stdout: JSON.stringify({ deliveryStatus: 'delivered',
      openConversationId: dws.directConversationId, openMessageId: 'sent' }) };
  } };
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  let ready = false;
  t.mock.getter(DwsSubscription.prototype, 'ready', () => ready);
  const client = new DingTalkClient({ dataDir: directory }, registry, { warn() {}, info() {} });
  t.after(async () => {
    try { await client.stop(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  client.policy = parsePolicy({ dws });
  const seen = [];
  client.startSubscription(line => seen.push(normalizeEvent(JSON.parse(line))));
  const chat = directChatId(dws.directConversationId);
  const send = (input = {}) => invokeOperation(client, 'message.send', { chat_id: chat,
    idempotency_key: 'private-send', content: { type: 'markdown', text: 'fixture' }, ...input });
  await assert.rejects(send(), /recent bound private message/);
  client.directDws.onEvent({ type: 'user_im_message_receive_o2o', sender_open_dingtalk_id: 'peer',
    conversation_id: dws.directConversationId, message_id: 'received', event_time: Date.now(), content: 'fixture',
  }, null, 'fixture-ready');
  await assert.rejects(send(), /not ready/);
  ready = true;
  await client.receiveDws({ ...fixture, sender_open_dingtalk_id: 'group-member' }, group);
  assert.deepEqual(seen.map(event => [event.chatType, event.senderId]), [
    ['p2p', seen[0].senderId], ['group', 'group-member'],
  ]);
  assert.notEqual(seen[0].senderId, dws.directPeerOpenId);
  // Core-authorized group-originated sends pass this same destination-only
  // input; it grants no access to the underlying private conversation.
  await assert.rejects(invokeOperation(client, 'message.media', { message_id: seen[0].messageId }), /private media/);
  await assert.rejects(send({ chat_id: directChatId('different-chat') }), /not authorized/);
  await assert.rejects(send({ chat_id: chat + '=' }), /not authorized/);
  await assert.rejects(send({ chat_id: chatId(dws.directConversationId) }), /group is disabled/);
  await assert.rejects(send({ content: { type: 'file', path: 'unused' } }), /Markdown text only/);
  await assert.rejects(send({ user_id: 'peer' }), /not authorized/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await send(), { chat_id: chat, message_id: directMessageId(dws.directConversationId, 'sent') });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[calls[0].args.indexOf('--open-dingtalk-id') + 1], 'peer');
  assert.equal(calls[0].input, 'fixture');
  client.policy = parsePolicy({ dws: { ...dws, directPeerIsOwner: false } });
  await assert.rejects(send(), /not authorized/);
  assert.equal(calls.length, 1);
});

test('DingTalk direct drops report only bounded reasons, throttled per reason, after matching the binding', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'ovsa-ding-private-drops-'));
  const dws = { ...config, allGroups: true, sendAs: 'user', userOpenId: 'self',
    directPeerOpenId: 'peer', directConversationId: 'private-chat' };
  t.mock.method(DwsSubscription.prototype, 'start', function () {});
  t.mock.method(DwsSubscription.prototype, 'startDirect', function () {});
  const logs = [], seen = [];
  const client = new DingTalkClient({ dataDir: directory }, {}, { warn(...entry) { logs.push(entry); }, info() {} });
  t.after(async () => {
    try { await client.stop(); } finally { await rm(directory, { recursive: true, force: true }); }
  });
  client.policy = parsePolicy({ dws });
  client.startSubscription(line => seen.push(line));
  const now = Date.now();
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const event = { type: 'user_im_message_receive_o2o', sender_open_dingtalk_id: 'peer',
    conversation_id: dws.directConversationId, message_id: 'private-id', event_time: now - 300_001, content: 'private payload' };
  const receive = (overrides = {}, token = 'fixture-ready') => client.directDws.onEvent({ ...event, ...overrides }, null, token);
  receive({ sender_open_dingtalk_id: 'other' });
  receive({}, null);
  receive();
  receive();
  receive({ event_time: 'invalid' });
  time += 60_000;
  receive();
  assert.deepEqual(logs.filter(([key]) => key === 'dingtalk_direct_event_dropped').map(([, data]) => data),
    [{ reason: 'stale_event' }, { reason: 'invalid_event_time' }, { reason: 'stale_event' }]);
  assert.equal(seen.length, 0);
});

test('DWS direct fallback accepts the v1.0.70 projected receipt shapes and rejects ambiguous confirmations', async () => {
  const route = { profile: config.profile, conversationId: 'private', peerOpenId: 'peer',
    selfOpenId: 'self', tenantId: 'corp' };
  const conf = { ...config, ...route, directPeerOpenId: 'peer', directConversationId: 'private', sendAs: 'user' };
  const options = { route, key: 'receipt-shape', text: 'fixture', timeoutMs: 3000 };
  const receipt = { openMessageId: 'sent', openConversationId: 'private', senderOpenDingTalkId: 'self' };
  const tryShape = async (body, confirmed) => {
    let sendCount = 0, queryCount = 0;
    const registry = { async run(_bin, args) {
      if (args.includes('+messages-send')) {
        sendCount++;
        return { code: 0, stdout: '{"deliveryStatus":"delivered","openMessageId":"sent"}' };
      }
      assert.ok(args.includes('list-by-ids'));
      queryCount++;
      return { code: 0, stdout: JSON.stringify(body) };
    } };
    if (confirmed) assert.equal(await sendDwsDirect(registry, conf, options), 'sent');
    else await assert.rejects(sendDwsDirect(registry, conf, options), /did not confirm the private conversation/);
    assert.deepEqual([sendCount, queryCount], [1, 1]);
  };
  for (const body of [{ messages: [receipt] }, { result: { messages: [receipt] } }, { result: [receipt] }]) {
    await tryShape(body, true);
    await tryShape({ ok: true, outcome: 'success', data: body }, true);
  }
  for (const body of [
    { messages: [{ ...receipt, openConversationId: 'different' }] }, { result: [{ ...receipt, senderOpenDingTalkId: 'other' }] },
    { messages: [receipt, receipt] }, { messages: [receipt], result: [receipt] }, { ok: false, messages: [receipt] },
    { data: { messages: [receipt] } }, { result: { messages: 'invalid' } },
  ]) await tryShape(body, false);
});

test('DWS direct send verifies canonical receipt conversation and never retries a contradiction', async () => {
  const route = { profile: config.profile, conversationId: 'private', peerOpenId: 'peer',
    selfOpenId: 'self', tenantId: 'corp' };
  const conf = { ...config, ...route, directPeerOpenId: 'peer', directConversationId: 'private', sendAs: 'user' };
  const options = { route, key: 'canonical-shape', text: 'fixture', timeoutMs: 3000 };
  for (const [body, valid] of [
    [{ conversationId: 'private' }, true],
    [{ conversationId: 'private', openConversationId: 'private' }, true],
    [{ conversationId: 'wrong' }, false],
    [{ conversationId: 'private', openConversationId: 'wrong' }, false],
    [{ conversationId: 'wrong', openConversationId: 'private' }, false],
  ]) {
    let sends = 0;
    const registry = { async run(_bin, args) {
      assert.ok(args.includes('+messages-send'), 'no reverse query should run for a present address');
      sends++;
      return { code: 0, stdout: JSON.stringify({ deliveryStatus: 'delivered', openMessageId: 'sent', ...body }) };
    } };
    if (valid) assert.equal(await sendDwsDirect(registry, conf, options), 'sent');
    else await assert.rejects(sendDwsDirect(registry, conf, options), /did not confirm private delivery/);
    assert.equal(sends, 1);
  }
});
