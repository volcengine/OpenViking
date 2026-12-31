// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveCardAction } from '../src/card-messages.mjs';
import { normalizeLarkEvent } from '../src/connectors/lark-events.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { LarkMessageEdits } from '../src/lark-message-edits.mjs';
import { GroupPolicy } from '../src/group-policy.mjs';
import { FailurePolicy } from '../src/notices.mjs';
import { groupAccess } from '../src/lark-group-access.mjs';
import { guardDelivery, redactExternal } from '../src/governance-policy.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const logger = { debug() {}, warn() {}, info() {}, error() {}, child() { return this; } };
const group = 'oc_internal0123456';
const scope = { connectorInstance: 'lark', tenantKey: 'tenant', chatId: group };
const saved = { permissionsEnabled: true, internalAccess: 'delegate', whitelist: [scope] };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-test-'));
  const dataDir = path.join(root, 'data', 'primary');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = { dataDir, instanceId: 'primary', agentName: '旧名称', soulUri: 'viking://~/memories/soul.md',
    soulText: '旧正文', workerSlots: 3, workerReservedSlots: 1, workspace: root, tempDir: dataDir,
    channel: 'lark', maxReplyChars: 2000, scheduler: 'workers' };
  const store = new Store(path.join(root, 'temp.sqlite3'), logger);
  store.initializeCognition('codex', 'runtime');
  const connectors = fakeConnectors({ owners: { lark: { id: 'ou_owner0123456', target: { user_id: 'ou_owner0123456' } } } });
  const actions = new ActionService({ config, logger, connectors, store });
  const host = { config, store, connectors, actions, logger };
  const ctl = new GroupPolicy(host);
  ctl.prime();
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  const save = async (change = {}) => {
    const result = await ctl.handle({ ...saved, action: 'permissions', expected: ctl.view().permissionsRevision, ...change });
    assert.equal(result.status, 200, result.body.error);
    return result.body;
  };
  const inbound = (id, opts = {}) => store.ingest(chatEvent({ chatId: group, chatType: 'group', external: false,
    messageId: 'om_case01234567' + id, ...opts })).inbound;
  const call = (name, input) => actions.call(name, input, { authority: 'runtime' });
  return { host, ctl, save, inbound, call };
}

test('listen and persona edits never affect permissions, including after disable and restart', async t => {
  const { host, ctl, save, inbound } = fixture(t);
  const listen = path.join(host.config.dataDir, 'listen.json');
  fs.writeFileSync(listen, '{');
  assert.equal(host.config.governance, null);
  inbound('known');
  await save();
  const text = fs.readFileSync(ctl.file, 'utf8');
  for (const value of ['{}', '{', '{"*":"mention"}']) {
    fs.writeFileSync(listen, value);
    assert.equal(host.config.governance.internalAccess, 'delegate');
    assert.equal(fs.readFileSync(ctl.file, 'utf8'), text);
  }
  fs.writeFileSync(path.join(host.config.dataDir, 'SOUL.md'), 'persona edit');
  assert.equal(fs.readFileSync(ctl.file, 'utf8'), text);
  const stale = ctl.view().permissionsRevision;
  await save({ permissionsEnabled: false });
  const restarted = new GroupPolicy(host);
  restarted.prime();
  assert.equal(host.config.governance, null);
  assert.deepEqual(restarted.view().whitelist, [scope]);
  assert.equal(restarted.view().internalAccess, 'delegate');
  assert.equal((await ctl.handle({ ...saved, expected: stale })).status, 400);
  assert.equal((await ctl.handle({ action: 'permissions', ...saved, expected: stale })).status, 409);
});

test('bare IDs cannot authorize a group, even with unique history or a previous binding', async t => {
  const { host, ctl, inbound, save } = fixture(t);
  inbound('known');
  host.store.setSetting('governance_legacy_groups', JSON.stringify([scope]));
  const raw = JSON.stringify({ ...saved, whitelist: [group] });
  fs.writeFileSync(ctl.file, raw);
  assert.equal(ctl.view().sections.permissions, 'invalid');
  assert.equal(groupAccess(host.config.governance, inbound('same')), 'observe_only');
  assert.throws(() => new GroupPolicy(host).prime(), /Invalid SuperAgent/);
  assert.equal(fs.readFileSync(ctl.file, 'utf8'), raw);
  fs.writeFileSync(ctl.file, JSON.stringify({ ...saved, whitelist: [] }));
  ctl.prime();
  assert.equal(groupAccess(host.config.governance, inbound('again')), 'observe_only');
  await save();
  assert.equal(groupAccess(host.config.governance, inbound('granted')), 'delegate');
  assert.equal(groupAccess(host.config.governance, inbound('other', { tenantKey: 'second' })), 'observe_only');
});

test('new grants require an exact known internal group, with no ambiguous or malformed fallback', async t => {
  const { ctl, inbound, save } = fixture(t);
  inbound('known');
  inbound('other', { tenantKey: 'second', external: true });
  inbound('no-proof', { tenantKey: 'third', external: undefined });
  const { groups } = (await ctl.handle({ action: 'group_scopes', chatIds: [group] })).body;
  assert.deepEqual(groups.map(g => [g.tenantKey, g.external]).sort(), [['second', true], ['tenant', false], ['third', null]]);
  for (const whitelist of [[group], [scope, { ...scope }], [{ ...scope, tenantKey: '-' }], [{ ...scope, tenantKey: 'unseen' }],
    [{ ...scope, tenantKey: 'second' }], [{ ...scope, tenantKey: 'third' }], [{ ...scope, extra: true }]]) {
    assert.equal((await ctl.handle({ action: 'permissions', ...saved, whitelist, expected: ctl.view().permissionsRevision })).status, 400);
  }
  await save();
  const previous = fs.readFileSync(ctl.file, 'utf8');
  fs.writeFileSync(ctl.file, JSON.stringify({ ...saved, whitelist: [{ ...scope, tenantKey: null }] }));
  assert.equal(ctl.view().sections.permissions, 'invalid');
  fs.writeFileSync(ctl.file, previous);
  assert.equal(ctl.view().sections.permissions, 'applied');
});

test('replies cannot use a decision from another tenant with the same chat ID', async t => {
  const { host, inbound, save, call } = fixture(t);
  const a = inbound('a');
  const b = inbound('b', { tenantKey: 'second' });
  await save({ whitelist: [scope, { ...scope, tenantKey: 'second' }] });
  await assert.rejects(call('reply_message', { decision_id: b.eventId, message_id: a.messageId, markdown: 'test' }), /group policy/);
  assert.equal(host.connectors.calls.length, 0);
});

test('startup rejects corrupt or incomplete policy and a hot reload fails closed until repaired', async t => {
  const { ctl, host, save, inbound } = fixture(t);
  inbound('known');
  await save();
  const valid = fs.readFileSync(ctl.file, 'utf8');
  for (const broken of ['{', '{}', '{"version":2}', '{"version":2,"permissionsEnabled":"false"}']) {
    fs.writeFileSync(ctl.file, broken);
    assert.equal(ctl.view().sections.permissions, 'invalid');
    assert.equal(host.config.governance.invalid, true);
    const restarted = new GroupPolicy(host);
    assert.throws(() => restarted.prime(), /Invalid SuperAgent/);
    assert.equal(groupAccess(host.config.governance, { source: 'lark', chatType: 'group', chatId: group, external: true }), 'observe_only');
    fs.writeFileSync(ctl.file, valid);
    assert.equal(ctl.view().sections.permissions, 'applied');
  }
  fs.unlinkSync(ctl.file);
  assert.equal(host.config.governance.invalid, true);
  assert.throws(() => new GroupPolicy(host).prime(), /Invalid SuperAgent/);
});

test('real task scheduler accepts only whitelisted internal group triggers and owner direct requests', async t => {
  const { host, save, inbound, call } = fixture(t);
  const { store, actions, config } = host;
  const seen = [];
  const executor = { start({ task }) { seen.push(task.id); return { done: new Promise(() => {}), stop() {} }; } };
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db: store.db, config, executor, inbox, lineFor: row => 'line ' + row.seq });
  actions.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
  inbound('known');
  await save();
  const send = row => call('task', { action: 'create', trigger_ids: [row.eventId], title: '复核数据', note: '合成数据' });
  inbound('confirmed');
  assert.equal((await send(inbound('a', { external: undefined }))).data.task_id, 't1');
  const denied = row => assert.rejects(send(row), /cannot delegate/);
  await denied(inbound('b', { chatId: 'oc_other0123456' }));
  const other = inbound('second', { tenantKey: 'second' });
  await denied(other);
  await denied(inbound('connector', { connectorInstance: 'other' }));
  await save({ whitelist: [scope, { ...scope, tenantKey: 'second' }] });
  await assert.rejects(call('task', { action: 'create', follows: 't1', trigger_ids: [other.eventId], title: '另一租户' }), /another conversation/);
  await assert.rejects(call('task', { action: 'route', task_id: 't1', role: 'context', trigger_ids: [other.eventId] }), /another conversation/);
  await save();
  const beforeChange = inbound('before-change');
  await assert.rejects(send(inbound('c', { external: true })), error => {
    assert.equal(error.code, 'group_delegation_denied');
    assert.match(error.message, /cannot delegate/);
    assert.match(error.message, /do not retry or do the work locally/i);
    return true;
  });
  await denied(beforeChange);
  await denied(inbound('d', { external: undefined }));
  await save({ internalAccess: 'observe_only' });
  await denied(inbound('e'));
  assert.equal((await send(inbound('f', { chatId: 'oc_owner0123456', chatType: 'p2p', senderId: 'ou_owner0123456' }))).data.task_id, 't2');
  assert.deepEqual(seen, ['t1', 't2']);
});

test('an explicit observation for another tenant cannot remove protection from the reply', async t => {
  const { host, save, inbound, call } = fixture(t);
  inbound('known');
  await save();
  inbound('first', { external: true });
  const row = inbound('reply', { external: undefined });
  inbound('other-tenant', { tenantKey: 'other', external: false, threadId: 'other-thread' });
  await call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: 'a@example.test' });
  assert.doesNotMatch(host.connectors.calls.at(-1).input.content.text, /a@example/);
});

test('outbound Lark guard protects the actual connector, blocks cross-chat and interim output, redacts before sending', async t => {
  const { host, save, inbound, call } = fixture(t);
  inbound('known');
  await save();
  inbound('external', { external: true });
  host.config.groupPreferences = { hideIntermediateToolNoise: true };
  const row = inbound('x', { external: undefined });
  const deliver = (props = {}) => call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: '联系 a@example.test 13812345678', ...props });
  await assert.rejects(deliver({ interim: true }), /group policy/);
  await assert.rejects(call('reply_message', { decision_id: row.eventId, message_id: row.messageId, file_key: 'file_v2_synthetic' }), /group policy/);
  assert.equal(host.connectors.calls.length, 0);
  await deliver();
  const sent = host.connectors.calls.at(-1).input.content.text;
  assert.doesNotMatch(sent, /a@example|13812345678/);
  assert.match(sent, /已隐藏/);
  assert.equal(groupAccess(saved, { ...row, external: true }), 'external_redacted');
  assert.equal(guardDelivery(saved, { event: row, connector: 'lark', chatId: 'oc_another' }), 'other_chat');
  assert.doesNotMatch(redactExternal('https://example.test/x 内部资料 预算'), /example\.test|预算/);
});

test('a scoped report reaches only the configured owner and checks access again after content preparation', async t => {
  const { host, inbound, save, call } = fixture(t);
  const row = inbound('member');
  await save();
  const send = (event, extra = {}) => call('notify_owner', { decision_id: event.eventId, markdown: 'status', ...extra });
  for (const extra of [{ user_id: 'ou_other123456' }, { chat_id: group }, { target: {} },
    { source: 'other' }, { markdown: undefined, file_key: 'file_v2_test' }, { mention_user_ids: ['ou_other123456'] }]) {
    await assert.rejects(send(row, extra));
  }
  await assert.rejects(host.actions.deliver({
    caller: { trace: {} }, connector: 'lark', action: 'message.send', key: 'forged',
    input: { user_id: 'ou_other123456', content: { type: 'markdown', text: 'fake' } },
    scope: {}, inboundSeq: row.seq, metadata: { notify: 'owner', systemAlert: true },
  }), { code: 'other_chat' });
  assert.equal(host.connectors.calls.length, 0);
  await send(row);
  assert.equal(host.connectors.calls[0].input.user_id, 'ou_owner0123456');
  await assert.rejects(send(inbound('other', { tenantKey: 'other' })), { code: 'other_chat' });
  await assert.rejects(send(inbound('external', { external: true })), { code: 'other_chat' });
  const later = inbound('later');
  const prepare = host.actions.content.bind(host.actions);
  host.actions.content = async (...args) => {
    const content = await prepare(...args);
    await save({ whitelist: [] });
    return content;
  };
  await assert.rejects(send(later), { code: 'other_chat' });
  assert.equal(host.connectors.calls.length, 1);
});

test('operational alerts use a fixed category and sequence, suppress duplicates only after success', async t => {
  const { host, inbound, save, call } = fixture(t);
  const row = inbound('alert', { content: 'sensitive message body' });
  await save();
  const status = [];
  const failures = new FailurePolicy({ ...host, switchCard: () => assert.fail('no cards'),
    recordActivity: (_, data) => status.push(data.status) });
  const alert = () => failures.notifyRuntimeFailure({ inboundSeqs: [row.seq], error: 'sensitive upstream failure' });
  const owner = host.connectors.owners.lark;
  delete host.connectors.owners.lark;
  await assert.rejects(call('notify_owner', { decision_id: row.eventId, markdown: 'test' }), { code: 'owner_unknown' });
  await alert();
  assert.equal(status.at(-1), 'FAILED');
  host.connectors.owners.lark = owner;
  await alert();
  await alert();
  assert.equal(status.at(-1), 'MUTED');
  assert.equal(host.connectors.calls.length, 1);
  const { input } = host.connectors.calls[0];
  assert.equal(input.user_id, owner.id);
  assert.match(input.content.text, /Runtime/);
  assert.doesNotMatch(input.content.text, /sensitive|oc_|om_/);
  assert.equal(host.store.decisionOutcome(row.seq), null);
  assert.equal((await host.actions.notifyOwnerForEvent(row, 'forged', 'not-an-alert')).ok, false);
  await save({ whitelist: [] });
  assert.equal((await host.actions.notifyOwnerForEvent(row, 'revoked', 'fallback-notice')).ok, false);
  assert.equal(host.connectors.calls.length, 1);
});

test('a fallback transition may not retry a revoked group input', async t => {
  const { host, inbound, save } = fixture(t);
  const row = inbound('fallback');
  await save();
  const submitted = [];
  const failures = new FailurePolicy({ ...host, recordActivity() {},
    config: Object.assign(host.config, { primaryRuntime: 'codex', fallbackRuntime: 'pi', fallbackReturnAfterMs: 0 }),
    runtime: { async transition() { await save({ whitelist: [] }); return { ok: true }; },
      submit(items) { submitted.push(...items); return { accepted: true }; } } });
  assert.equal(await failures.tryModelFallback({ inboundSeqs: [row.seq], error: 'timeout' }), true);
  assert.deepEqual(submitted, []);
  assert.deepEqual(host.connectors.calls, []);
});

test('fallback tells the Router which group input cannot be delegated', async t => {
  const { host, inbound, save } = fixture(t);
  const team = inbound('internal');
  await save();
  const guest = inbound('guest', { chatId: 'oc_guest0123456', external: true });
  const submitted = [];
  const failures = new FailurePolicy({ ...host, recordActivity() {},
    config: Object.assign(host.config, { primaryRuntime: 'codex', fallbackRuntime: 'pi', fallbackReturnAfterMs: 0 }),
    runtime: { async transition() { return { ok: true }; },
      submit(items) { submitted.push(...items); return { accepted: true }; } } });
  assert.equal(await failures.tryModelFallback({ inboundSeqs: [team.seq, guest.seq], error: 'timeout' }), true);
  assert.deepEqual(submitted.map(item => item.seq), [team.seq, guest.seq]);
  assert.doesNotMatch(submitted[0].text, /group_delegation=denied/);
  assert.match(submitted[1].text, / group_delegation=denied /);
});

const documentUrl = 'https://docs.example.org/handbook/start';
const exceptions = { ...scope, allowTicketNumber: true, allowSenderMention: true, publicDocuments: [documentUrl] };

test('only the administrator can set external rules, and normal edits preserve them', async t => {
  const { host, ctl, inbound, save } = fixture(t);
  inbound('known');
  await save();
  const body = { ...saved, expected: ctl.view().permissionsRevision, action: 'permissions' };
  assert.equal((await ctl.handle({ ...body, externalRules: [exceptions] })).status, 400);
  const edit = rules => fs.writeFileSync(ctl.file, JSON.stringify({ ...saved, externalRules: rules }));
  for (const rules of [[exceptions, exceptions], [{ ...exceptions, tenantKey: '-' }],
    [{ ...exceptions, allowTicketNumber: 1 }], [{ ...exceptions, allowAll: true }],
    ...['http://docs.example.org/page', 'https://user@docs.example.org/page', 'https://127.0.0.1/page',
      'https://service.internal/page', documentUrl + '?token=secret', documentUrl + '#part'].map(url =>
      [{ ...exceptions, publicDocuments: [url] }])]) {
    edit(rules);
    assert.equal(host.config.governance.invalid, true);
  }
  edit([exceptions]);
  assert.equal((await ctl.handle(body)).status, 409);
  await save({ internalAccess: 'observe_only' });
  assert.deepEqual(JSON.parse(fs.readFileSync(ctl.file)).externalRules, [exceptions]);
});

test('external exceptions apply only to the exact audience, document and current sender reply', async t => {
  const { host, ctl, inbound, save, call } = fixture(t);
  inbound('known');
  await save();
  const senderId = 'ou_sender123456';
  const external = (id, opts = {}) => inbound(id, { senderId, external: true, ...opts });
  const reply = (row, ids = null, extra = {}) => call('reply_message', {
    message_id: row.messageId, decision_id: row.eventId,
    markdown: '日期 2024-02-29，工单号：12345678，编号：23456789，' + documentUrl,
    ...(ids && { mention_user_ids: ids }), ...extra,
  });
  const denied = external('default');
  await assert.rejects(reply(denied, [senderId]), /group policy/);
  await reply(denied);
  const latest = () => host.connectors.calls.at(-1).input.content;
  assert.match(latest().text, /2024-02-29/);
  assert.doesNotMatch(latest().text, /12345678|23456789|example/);
  fs.writeFileSync(ctl.file, JSON.stringify({ ...saved, externalRules: [exceptions] }));
  const other = external('foreign', { tenantKey: 'second' });
  await assert.rejects(reply(other, [senderId]), /group policy/);
  await reply(other);
  assert.doesNotMatch(latest().text, /12345678|example/);
  const row = external('allowed');
  await assert.rejects(reply(row, ['ou_another123456']), /group policy/);
  await assert.rejects(reply(row, null, { markdown: '@所有人' }), /group policy/);
  await assert.rejects(reply(row, null, { markdown: '<at user_id="all">All</at>' }), /group policy/);
  await reply(row, [senderId]);
  assert.deepEqual(latest().mentions, [{ id: senderId }]);
  assert.ok(latest().text.includes(documentUrl));
  assert.match(latest().text, /工单号：12345678/);
  assert.doesNotMatch(latest().text, /23456789/);
  fs.writeFileSync(ctl.file, JSON.stringify(saved));
  await assert.rejects(reply(external('revoked'), [senderId]), /group policy/);
  const secrets = ['2025-02-29', '13812345678', '工单号：123456789', 'password:12345678', documentUrl + '?token=key',
    documentUrl + '/private', 'https://user:pwd@docs.example.org/handbook/start', 'http://192.168.0.1/doc', 'C:\\secret\\path'];
  for (const text of secrets) {
    const result = redactExternal(text, exceptions);
    assert.doesNotMatch(result, /\d{8}|2025-|docs\.example|secret|192\.168/);
  }
});

test('a group policy does not redirect an owner timer or lift a chat timer restriction', async t => {
  const { host, save, inbound, call } = fixture(t);
  inbound('destination');
  await save();
  const due = (id, delivery) => host.store.ingest(normalizeEvent({
    protocol_version: '0.2', type: 'EVENT', connector: 'timer', instance: 'timer',
    id: 'timer:' + id, kind: 'reminder.due', occurred_at: 1_790_000_000_000,
    subject: { type: 'timer', id }, actor: null, content: { text: 'report', attachments: [] },
    conversation: null, message: null, reply_route: null,
    data: { timer: { id, occurrence_id: id, delivery } },
  })).inbound.eventId;
  const chat = due('chat', { mode: 'chat', source: 'lark', chat_id: group });
  const owner = due('owner', { mode: 'owner' });
  const notify = decision_id => call('notify_owner', { decision_id, markdown: 'status' });
  const send = decision_id => call('send_message', { decision_id, source: 'lark', chat_id: group, markdown: 'status' });
  await assert.rejects(notify(chat), { code: 'timer_delivery_target' });
  await assert.rejects(send(owner), { code: 'timer_delivery_target' });
  await send(chat);
  await notify(owner);
  assert.equal(host.connectors.calls[0].input.chat_id, group);
  assert.equal(host.connectors.calls[1].input.user_id, 'ou_owner0123456');
});

test('a same-size administrator edit immediately revokes access, including across a pending save', async t => {
  const { host, ctl, inbound, save } = fixture(t);
  const row = inbound('member');
  await save();
  const before = ctl.view().permissionsRevision;
  const raw = fs.readFileSync(ctl.file, 'utf8');
  fs.writeFileSync(ctl.file, raw.replace(group, group.slice(0, -1) + '9'));
  assert.equal(groupAccess(host.config.governance, row), 'observe_only');
  assert.equal((await ctl.handle({ action: 'permissions', expected: before, ...saved })).status, 409);
  assert.equal(groupAccess(host.config.governance, row), 'observe_only');
  assert.equal((await ctl.handle({ action: 'group_scopes', chatIds: ['bad'] })).status, 400);
});

test('Windows replace retries abort if the owner changes the permission file', { skip: process.platform !== 'win32' }, async t => {
  const { host, ctl, inbound, save } = fixture(t);
  const row = inbound('member');
  await save();
  const expected = ctl.view().permissionsRevision;
  const rename = fs.renameSync;
  let tries = 0;
  const revoked = JSON.stringify({ ...saved, whitelist: [] });
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target !== ctl.file) return rename(source, target);
    tries++;
    assert.ok(fs.existsSync(ctl.file + '.lock'));
    fs.writeFileSync(ctl.file, revoked);
    throw Object.assign(new Error('busy'), { code: 'EPERM' });
  });
  const pending = ctl.handle({ action: 'permissions', expected, ...saved });
  assert.equal((await ctl.handle({ action: 'permissions', expected, ...saved })).status, 409);
  assert.equal(groupAccess(host.config.governance, row), 'observe_only');
  assert.equal((await pending).status, 409);
  assert.equal(tries, 1);
  assert.equal(fs.readFileSync(ctl.file, 'utf8'), revoked);
  assert.deepEqual(fs.readdirSync(host.config.dataDir), ['group-policy.json']);
});

test('missing message IDs never inherit a known decision chat for replies or reactions', async t => {
  const { host, inbound, save, call } = fixture(t);
  const row = inbound('here');
  await save();
  for (const [name, extra] of [['reply_message', { markdown: 'test' }], ['react_to_message', { emoji_type: 'OK' }]]) {
    await assert.rejects(call(name, { decision_id: row.eventId, message_id: 'om_unknown123456', ...extra }), { code: 'unverified_target' });
  }
  assert.equal(host.connectors.calls.length, 0);
});

test('another thread does not replace the exact external sender mention target', async t => {
  const { host, ctl, inbound, save, call } = fixture(t);
  inbound('known');
  await save();
  fs.writeFileSync(ctl.file, JSON.stringify({ ...saved, externalRules: [exceptions] }));
  const row = inbound('sender', { threadId: 'thread-a', external: true, senderId: 'ou_sender123456' });
  inbound('newer', { threadId: 'thread-b', external: true });
  await call('reply_message', { message_id: row.messageId, decision_id: row.eventId, markdown: 'ok', mention_user_ids: [row.senderId] });
  assert.deepEqual(host.connectors.calls.at(-1).input.content.mentions, [{ id: row.senderId }]);
});

test('a public document is indivisible and technical vocabulary is not a credential', () => {
  const url = 'https://docs.example.org/home/confidential/20261231';
  const rule = { publicDocuments: [url] };
  const text = 'token budget, password policy, API key rotation, [manual](' + url + ')';
  assert.equal(redactExternal(text, rule), text);
  assert.doesNotMatch(redactExternal('token abc123xyz，password: qwerty，Bearer abcdefghi，token=abcd，' + url + '?private=1', rule), /abc123xyz|qwerty|abcdefghi|abcd|docs\.example/);
});

test('group controls leave non-owner private task delegation unchanged', async t => {
  const { host, inbound, save } = fixture(t);
  inbound('known');
  const event = inbound('private', { chatType: 'p2p', chatId: 'oc_private123456' });
  const canUse = () => host.actions.taskInputs([event.eventId]).length;
  assert.equal(canUse(), 1);
  await save();
  assert.equal(canUse(), 1);
});

test('a group task retains its precise scope after inbound history is pruned', async t => {
  const { host, inbound, save } = fixture(t);
  const row = inbound('origin');
  await save();
  const task = { origin_seq: row.seq, origin_instance: row.connectorInstance, origin_source: row.source,
    origin_chat: row.chatId, origin_chat_type: row.chatType, origin_scope: row.scopeKey };
  host.store.db.prepare('DELETE FROM connector_events WHERE seq = ?').run(row.seq);
  assert.equal(host.actions.sameTaskGroup(task, inbound('same', { threadId: 'thread' })), true);
  for (const props of [{ tenantKey: 'two' }, { chatId: 'oc_elsewhere' }, { connectorInstance: 'other' }]) {
    assert.equal(host.actions.sameTaskGroup(task, inbound('foreign' + JSON.stringify(props).length, props)), false);
  }
  assert.equal(host.actions.sameTaskGroup({ ...task, origin_scope: 'bad' }, row), false);
  assert.equal(host.actions.sameTaskGroup({ ...task, origin_scope: JSON.stringify(['lark', 'conversation', 'tenant', group, 42]) }, row), false);
});

test('only a confirmed delivery by the same account in the current group can be retracted', async t => {
  const { host, inbound, save, call } = fixture(t);
  const row = inbound('self');
  let account = 'ou_bot12345678';
  host.connectors.connector = () => ({ self: { id: account } });
  await save();
  const sent = await call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: 'report' });
  const message_id = sent.data.message_id;
  const retract = (decision_id, id = message_id) => call('retract_message', { decision_id, message_id: id });
  await assert.rejects(retract(row.eventId, row.messageId), { code: 'unverified_target' });
  await assert.rejects(retract(row.eventId, 'om_unknown123456'), { code: 'unverified_target' });
  await assert.rejects(call('retract_message', { message_id }), /group policy/);
  account = 'ou_other123456';
  await assert.rejects(retract(row.eventId), { code: 'unverified_target' });
  account = 'ou_bot12345678';
  host.store.db.prepare("UPDATE outbox SET status = 'UNCERTAIN' WHERE remote_message_id = ?").run(message_id);
  await assert.rejects(retract(row.eventId), { code: 'unverified_target' });
  host.store.db.prepare("UPDATE outbox SET status = 'SENT' WHERE remote_message_id = ?").run(message_id);
  const other = inbound('other', { tenantKey: 'second' });
  const elsewhere = inbound('else', { chatId: 'oc_different' });
  await save({ whitelist: [scope, { ...scope, tenantKey: 'second' }, { ...scope, chatId: elsewhere.chatId }] });
  await assert.rejects(retract(other.eventId), /group policy/);
  await assert.rejects(retract(elsewhere.eventId), /group policy/);
  await save({ whitelist: [] });
  await assert.rejects(retract(row.eventId), /group policy/);
  await save();
  assert.equal(host.connectors.calls.length, 1);
  await retract(row.eventId);
  assert.equal(host.connectors.calls.at(-1).action, 'message.retract');
});

test('a newer audience or revoked grant blocks worker edits even when the lookup started earlier', async t => {
  const { host, inbound, save } = fixture(t);
  const original = inbound('edit');
  await save();
  const inbox = new MessageInbox({ db: host.store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db: host.store.db, config: host.config, inbox, lineFor: row => row.content,
    executor: { start: () => ({ done: new Promise(() => {}), stop() {} }) } });
  const task = tasks.create({ rows: host.store.acceptedEvents(original.eventId), runtime: 'pi', title: 'edit' });
  let duringLookup;
  const edits = new LarkMessageEdits({
    ...host, maxEventBytes: 10000, tasks,
    connectors: { available: () => true, async invoke() {
      await duringLookup();
      return [{ id: original.messageId, chatId: group, updatedAt: original.createTimeMs + 100, text: 'revision' }];
    } },
  });
  assert.equal(edits.recentInputs(0)[0].task_id, task.id);
  duringLookup = () => save({ whitelist: [] });
  await edits.check();
  await save();
  duringLookup = () => inbound('changed', { external: true, threadId: 'different' });
  await edits.check();
  assert.deepEqual(tasks.check(task.id), []);
  assert.equal(host.store.db.prepare("SELECT count(*) n FROM connector_events WHERE kind = 'message.task_edited'").get().n, 0);
  duringLookup = () => inbound('restored');
  await edits.check();
  assert.deepEqual(tasks.check(task.id).map(row => row.text), ['revision']);
  tasks.shutdown();
  inbox.stop();
});

test('duplicate message IDs and ambiguous plain sends cannot resolve to a different tenant', async t => {
  const { host, inbound, save, call } = fixture(t);
  const row = inbound('a');
  inbound('other', { messageId: row.messageId, tenantKey: 'second', eventId: 'message:other' });
  await save({ whitelist: [scope, { ...scope, tenantKey: 'second' }] });
  const decision_id = row.eventId;
  await assert.rejects(call('send_message', { decision_id, chat_id: group, markdown: 'no' }), { code: 'unverified_target' });
  await assert.rejects(call('reply_message', { decision_id, message_id: row.messageId, markdown: 'no' }), { code: 'unverified_target' });
  assert.equal(host.connectors.calls.length, 0);
});

test('worker lookup cannot carry a mixed batch past newly enabled group controls', async t => {
  const { host, inbound, save, call } = fixture(t);
  const { store, config, actions } = host;
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db: store.db, config, inbox, lineFor: row => row.content,
    executor: { start: () => ({ done: new Promise(() => {}), stop() {} }) } });
  actions.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
  const other = { ...scope, chatId: 'oc_another0123456' };
  const dm = { chatId: 'oc_direct0123456', chatType: 'p2p', senderId: host.connectors.owner('lark').id };
  let lookups = 0;
  actions.resolveWorker = async () => {
    lookups++;
    await save({ whitelist: [scope, other] });
    return { runtime: 'codex' };
  };
  const create = async (rows, follows) => {
    await save({ permissionsEnabled: false, whitelist: [] });
    return call('task', { action: 'create', trigger_ids: rows.map(row => row.eventId),
      title: 'Review', ...(follows && { follows }) });
  };
  try {
    await assert.rejects(create([inbound('first'), inbound('other', other)]), { code: 'other_chat' });
    await assert.rejects(create([inbound('dm', dm), inbound('group')]), { code: 'other_chat' });
    await assert.rejects(create([inbound('unknown', { tenantKey: 'another' })]), { code: 'group_delegation_denied' });
    assert.equal((await create([inbound('one'), inbound('two', { threadId: 'thread' })])).data.task_id, 't1');
    await assert.rejects(create([inbound('foreign', other)], 't1'), { code: 'other_chat' });
    assert.equal((await create([inbound('follow')], 't1')).data.task_id, 't2');
    assert.equal(lookups, 6);
  } finally {
    tasks.shutdown();
    inbox.stop();
  }
});

test('worker routing and follows survive history cleanup only for the original group', async t => {
  const { host, inbound, save, call } = fixture(t);
  const { store, config, actions } = host;
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db: store.db, config, inbox, lineFor: row => row.content,
    executor: { start: () => ({ done: new Promise(() => {}), stop() {} }) } });
  actions.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
  try {
    const first = inbound('origin', { threadId: 'first' });
    inbound('knownother', { tenantKey: 'second' });
    await save({ whitelist: [scope, { ...scope, tenantKey: 'second' }] });
    const create = (row, follows) => call('task', { action: 'create', trigger_ids: [row.eventId],
      title: 'Synthetic review', ...(follows && { follows }) });
    const route = row => call('task', { action: 'route', task_id: 't1', role: 'context', trigger_ids: [row.eventId] });
    await create(first);
    store.db.prepare('DELETE FROM connector_events WHERE seq = ?').run(first.seq);
    const foreign = inbound('foreign', { tenantKey: 'second' });
    await assert.rejects(route(foreign), /another conversation/);
    await assert.rejects(create(foreign, 't1'), /another conversation/);
    await route(inbound('same', { threadId: 'second' }));
    assert.equal((await create(inbound('follow'), 't1')).data.task_id, 't2');
  } finally {
    tasks.shutdown();
    inbox.stop();
  }
});

test('one indexed directory read covers duplicate IDs and multiple tenants and connectors', async t => {
  const { host, inbound } = fixture(t);
  inbound('a');
  inbound('b', { tenantKey: 'other', external: true });
  inbound('c', { connectorInstance: 'lark-alt', external: undefined });
  inbound('d', { connectorInstance: 'lark-alt', tenantKey: 'other' });
  const db = host.store.db;
  const plans = [];
  const ctl = new GroupPolicy({ config: host.config, store: { db: { prepare(sql) {
    return { all(...args) {
      plans.push(db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail));
      return db.prepare(sql).all(...args);
    } };
  } } } });
  const ids = [group, group, ...Array.from({ length: 298 }, (_, i) => 'oc_miss' + i)];
  const { body } = await ctl.handle({ action: 'group_scopes', chatIds: ids });
  assert.deepEqual(body.groups.map(g => [g.connectorInstance, g.tenantKey, g.external]).sort(), [
    ['lark', 'other', true], ['lark', 'tenant', false], ['lark-alt', 'other', false], ['lark-alt', 'tenant', null],
  ]);
  assert.equal(plans.length, 1);
  const plan = plans[0].join(' ');
  assert.match(plan, /connector_events_lark_destination/);
  assert.match(plan, /connector_events_audience/);
  assert.doesNotMatch(plan, /SCAN connector_events|TEMP B-TREE/);
});

test('public documents end at punctuation, keeping prose and masking private suffixes and IDs', () => {
  const url = 'https://docs.example.org/r1.2/home/confidential/20261231';
  const rule = { publicDocuments: [url] };
  for (const text of ['（' + url + '）以及说明', '`' + url + '`、说明', url + '、以及说明', url + '；继续',
    url + '.', url + '.说明', url + '; 继续', '[guide](' + url + ')然后继续', '[guide](' + url + ').', url + '。app-server、on-premise 和 cli-helper']) {
    assert.equal(redactExternal(text, rule), text);
  }
  for (const suffix of ['?token=abc', '#private', '/extra', '.private', '%2Fprivate']) {
    assert.equal(redactExternal(url + suffix + '；说明', rule), '[链接已隐藏]；说明');
  }
  for (const id of ['ou_abcdef', 'oc_abcdef', 'om_abcdef', 'on_abcdef', 'cli_abcdef', 'app_abcdef', 'sk-abcdef', 'sk_abcdef', 'app-abc123', 'cli-123abc', 'ou-abcdef']) {
    assert.equal(redactExternal(id, rule), '[标识已隐藏]');
  }
});

function deliveryFixture(t) {
  const fixtureState = fixture(t);
  const { host, inbound } = fixtureState;
  const owner = { chatId: 'oc_ownerDM123456', senderId: host.connectors.owner('lark').id, chatType: 'p2p' };
  const dm = inbound('dm', owner);
  const row = inbound('group');
  host.config.profile = 'test-profile';
  host.connectors.connector = () => ({ self: { id: 'ou_bot12345678' } });
  const { calls } = host.connectors;
  host.connectors.invoke = async (connector, action, input) => {
    calls.push({ connector, action, input });
    return { message_id: 'om_delivery00000' + calls.length, chat_id: input.user_id ? owner.chatId : input.chat_id };
  };
  return { ...fixtureState, owner, row, dm, calls };
}

test('a confirmed idempotent retry keeps the destination and a replay never sends twice', async t => {
  const { host, row, save, call, calls } = deliveryFixture(t);
  await save();
  const decision_id = row.eventId;
  const send = () => call('reply_message', { decision_id, message_id: row.messageId, markdown: 'report' });
  const invoke = host.connectors.invoke;
  host.connectors.invoke = async () => { throw new Error('timeout'); };
  await assert.rejects(send(), /timeout/);
  host.connectors.invoke = invoke;
  const { data: { message_id } } = await send();
  assert.equal((await send()).data.duplicate, true);
  assert.equal(calls.length, 1);
  assert.equal(host.store.db.prepare('SELECT attempt_count FROM outbox WHERE remote_message_id = ?').get(message_id).attempt_count, 2);
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await call('reply_message', { decision_id, message_id, markdown: 'follow-up' });
  await call('retract_message', { decision_id, message_id });
  assert.deepEqual(calls.map(c => c.action), ['message.reply', 'message.react', 'message.reply', 'message.retract']);
});

test('changing the bot during uncertainty does not reclaim an earlier reservation', async t => {
  const { host, row, save, call, calls } = deliveryFixture(t);
  await save();
  const send = () => call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: 'report' });
  const invoke = host.connectors.invoke;
  host.connectors.invoke = async () => { throw new Error('timeout'); };
  await assert.rejects(send(), /timeout/);
  host.connectors.invoke = invoke;
  host.connectors.connector = () => ({ self: { id: 'ou_changed12345678' } });
  await assert.rejects(send(), { code: 'uncertain_not_retried' });
  assert.equal(calls.length, 0);
});

test('damaged receipts cannot authorize another action or reclaim a bound Lark reservation', async t => {
  const { host, row, save, call, calls } = deliveryFixture(t);
  await save();
  const decision_id = row.eventId;
  const send = markdown => call('reply_message', { decision_id, message_id: row.messageId, markdown });
  const { data: { message_id } } = await send('delivered');
  const invoke = host.connectors.invoke;
  host.connectors.invoke = async () => { throw new Error('timeout'); };
  await assert.rejects(send('retry'), /timeout/);
  host.connectors.invoke = invoke;
  host.store.db.exec("UPDATE cognition_journal SET detail_json = '{' WHERE kind = 'outbound'");
  await assert.rejects(send('retry'), { code: 'uncertain_not_retried' });
  await assert.rejects(call('retract_message', { decision_id, message_id }), { code: 'unverified_target' });
  for (const value of ['', '{}']) {
    host.store.db.prepare("UPDATE cognition_journal SET detail_json = ? WHERE kind = 'outbound'").run(value);
    await assert.rejects(send('retry'), { code: 'uncertain_not_retried' });
  }
  host.store.db.exec("DELETE FROM cognition_journal WHERE kind = 'outbound'");
  await assert.rejects(send('retry'), { code: 'uncertain_not_retried' });
  assert.equal(calls.length, 1);
});

test('messages sent with policy off remain bound to the actual chat and bot after enabling', async t => {
  const { host, row, dm, save, call, calls } = deliveryFixture(t);
  const { data: { message_id } } = await call('send_message', { decision_id: dm.eventId, chat_id: group, markdown: 'hello' });
  await save();
  const decision_id = row.eventId;
  await call('reply_message', { decision_id, message_id, markdown: 'reply' });
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await save({ whitelist: [] });
  await assert.rejects(call('retract_message', { decision_id, message_id }), /group policy/);
  await save();
  await call('retract_message', { decision_id, message_id });
  host.connectors.connector = () => ({ self: { id: 'ou_changed12345678' } });
  await assert.rejects(call('react_to_message', { decision_id, message_id, emoji_type: 'OK' }), { code: 'unverified_target' });
  assert.equal(calls.length, 4);
});

test('owner notifications use their confirmed direct chat, never their source group', async t => {
  const { host, row, dm, owner, inbound, save, call, calls } = deliveryFixture(t);
  await save();
  const notify = () => call('notify_owner', { decision_id: row.eventId, markdown: 'report' });
  const { data: { message_id } } = await notify();
  assert.equal((await notify()).data.duplicate, true);
  assert.equal(calls.length, 1);
  assert.equal(host.actions.messageScope('lark', message_id).chat_id, owner.chatId);
  await assert.rejects(call('reply_message', { decision_id: row.eventId, message_id, markdown: 'leak' }), { code: 'other_chat' });
  const decision_id = dm.eventId;
  await call('reply_message', { decision_id, message_id, markdown: 'reply' });
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await call('retract_message', { decision_id, message_id });
  assert.equal(calls.length, 4);
  inbound('collision', { chatId: owner.chatId, tenantKey: 'other' });
  await assert.rejects(call('reply_message', { decision_id, message_id, markdown: 'conflict' }), { code: 'unverified_target' });
});

test('legacy owner card replies use the registered destination even after outbox cleanup', async t => {
  const { host, row, owner, inbound, save, call, calls } = deliveryFixture(t);
  const { data: { message_id } } = await call('notify_owner', { decision_id: row.eventId, card: { elements: [] } });
  host.store.db.exec("UPDATE cognition_journal SET detail_json = json_remove(detail_json, '$.larkDelivery')");
  const click = inbound('click', { ...owner, kind: 'message.action', messageType: 'card_action', parentId: message_id });
  await save();
  const decision_id = click.eventId;
  await call('reply_message', { decision_id, message_id, markdown: 'reply' });
  await assert.rejects(call('retract_message', { decision_id, message_id }), { code: 'unverified_target' });
  host.store.db.prepare('DELETE FROM outbox WHERE remote_message_id = ?').run(message_id);
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await assert.rejects(call('reply_message', { decision_id: row.eventId, message_id, markdown: 'leak' }), { code: 'other_chat' });
  host.config.profile = 'other';
  await assert.rejects(call('reply_message', { decision_id, message_id, markdown: 'stale' }), { code: 'unverified_target' });
  assert.equal(calls.length, 3);
});

test('a legacy cross-chat send needs an unambiguous destination, never the decision chat', async t => {
  const { host, row, dm, inbound, save, call, calls } = deliveryFixture(t);
  const { data: { message_id } } = await call('send_message', { decision_id: dm.eventId, chat_id: group, markdown: 'hello' });
  host.store.db.exec("UPDATE cognition_journal SET detail_json = json_remove(detail_json, '$.larkDelivery')");
  await save();
  const decision_id = row.eventId;
  await call('reply_message', { decision_id, message_id, markdown: 'valid' });
  await assert.rejects(call('retract_message', { decision_id, message_id }), { code: 'unverified_target' });
  inbound('collision', { chatId: group, tenantKey: 'another' });
  await assert.rejects(call('reply_message', { decision_id, message_id, markdown: 'ambiguous' }), { code: 'unverified_target' });
  assert.equal(calls.length, 2);
});

test('legacy replies require a verified parent, and retraction needs independent sender evidence', async t => {
  const { host, row, save, call, calls, inbound } = deliveryFixture(t);
  const decision_id = row.eventId;
  const { data: { message_id } } = await call('reply_message', { decision_id, message_id: row.messageId, markdown: 'legacy' });
  host.store.db.exec("UPDATE cognition_journal SET detail_json = json_remove(detail_json, '$.larkDelivery')");
  await save();
  await call('react_to_message', { decision_id, message_id, emoji_type: 'OK' });
  await assert.rejects(call('retract_message', { decision_id, message_id }), { code: 'unverified_target' });
  host.store.db.prepare("UPDATE outbox SET payload_json = '{}' WHERE remote_message_id = ?").run(message_id);
  await assert.rejects(call('reply_message', { decision_id, message_id, markdown: 'no fallback' }), { code: 'unverified_target' });
  const self = inbound('self', { messageId: message_id, senderType: 'app', senderId: 'ou_bot12345678' });
  host.store.db.prepare("UPDATE outbox SET result_json = json_set(result_json, '$.chat_id', ?) WHERE remote_message_id = ?")
    .run(group, message_id);
  await call('retract_message', { decision_id: self.eventId, message_id });
  assert.equal(calls.length, 3);
});

test('a user-addressed receipt must confirm the owner route and cannot borrow the decision', async t => {
  const { host, row, dm, save, call, calls } = deliveryFixture(t);
  await save();
  const { data: { message_id } } = await call('notify_owner', { decision_id: row.eventId, markdown: 'report' });
  const reply = () => call('reply_message', { decision_id: dm.eventId, message_id, markdown: 'reply' });
  const db = host.store.db;
  const receipt = db.prepare("UPDATE outbox SET result_json = json_set(result_json, '$.chat_id', ?) WHERE remote_message_id = ?");
  receipt.run(null, message_id);
  await assert.rejects(reply(), { code: 'unverified_target' });
  receipt.run(group, message_id);
  await assert.rejects(reply(), { code: 'unverified_target' });
  receipt.run(dm.chatId, message_id);
  host.connectors.owners.lark = { id: 'ou_changed000000', target: { user_id: 'ou_changed000000' } };
  await assert.rejects(reply(), { code: 'unverified_target' });
  assert.equal(calls.length, 1);
});

async function firstOwnerCard(t, { legacy = false } = {}) {
  const { host, inbound, save, call } = fixture(t);
  const groupEvent = inbound('firstCard');
  const owner = host.connectors.owner('lark').id;
  const message_id = 'om_initialCard1234';
  const chatId = 'oc_firstOwner1234';
  const { store, connectors, config } = host;
  config.profile = 'test-profile';
  connectors.connector = () => ({ self: { id: 'ou_bot12345678' } });
  const sent = [];
  connectors.invoke = async (_connector, action, input) => {
    sent.push({ action, input });
    return { message_id: sent.length === 1 ? message_id : 'om_result0123456' + sent.length, chat_id: chatId };
  };
  const notify = () => call('notify_owner', { decision_id: groupEvent.eventId, card: { elements: [] } });
  assert.equal((await notify()).data.delivery_warning, undefined);
  const db = store.db;
  const scope = () => JSON.parse(db.prepare('SELECT scope_json FROM lark_cards WHERE message_id = ?').get(message_id).scope_json);
  if (legacy) {
    db.prepare('UPDATE lark_cards SET scope_json = ? WHERE message_id = ?').run(JSON.stringify({
      instance: 'lark', conversation: { id: chatId, type: 'group', tenant_id: 'tenant', thread_id: null }, threadRootId: null,
    }), message_id);
  }
  const click = (extra = {}) => resolveCardAction(db, normalizeEvent(normalizeLarkEvent({
    type: 'card.action.trigger', event_id: 'first-owner-click', message_id, chat_id: chatId,
    operator_id: owner, timestamp: String(Date.now()), action_tag: 'button', action_value: { ok: true }, ...extra,
  })), config.profile, host.actions);
  const receive = () => inbound('firstDM', { chatId, chatType: 'p2p', senderId: owner });
  const reply = (decision_id) => call('reply_message', { decision_id, message_id, markdown: 'ack' });
  return { host, groupEvent, sent, scope, click, receive, save, reply, db, chatId, inbound, notify, call, message_id };
}

test('the first owner card is direct before any DM, even when sent with policy off', async t => {
  const { host, groupEvent, scope, click, receive, save, reply, sent, notify } = await firstOwnerCard(t);
  assert.equal(scope().conversation.type, 'p2p');
  assert.equal(click().chatType, 'p2p');
  assert.throws(() => click({ operator_id: 'ou_other12345678' }));
  assert.equal((await notify()).data.duplicate, true);
  const dm = receive();
  await save();
  await assert.rejects(notify(), { code: 'other_chat' });
  await reply(dm.eventId);
  const event = host.store.ingest(click()).inbound;
  assert.equal(event.chatType, 'p2p');
  await reply(event.eventId);
  await assert.rejects(reply(groupEvent.eventId), { code: 'other_chat' });
  assert.deepEqual(sent.map(item => item.action), ['message.send', 'message.reply', 'message.reply']);
});

test('a misclassified owner card recovers its confirmed DM for replies and clicks without rewriting history', async t => {
  const { host, scope, click, receive, save, reply, sent } = await firstOwnerCard(t, { legacy: true });
  const dm = receive();
  await save();
  await reply(dm.eventId);
  const callback = click();
  assert.equal(callback.conversationKey, dm.conversationKey);
  assert.equal(callback.chatType, 'p2p');
  await reply(host.store.ingest(callback).inbound.eventId);
  assert.equal(scope().conversation.type, 'group');
  assert.equal(sent.length, 3);
});

test('an owner card cannot change audience on conflicting, missing or forged evidence', async t => {
  const { host, click, receive, save, reply, db, chatId, inbound, sent } = await firstOwnerCard(t, { legacy: true });
  const dm = receive();
  await save();
  assert.throws(() => click({ operator_id: 'ou_other12345678' }));
  assert.throws(() => click({ chat_id: group }));
  const deny = async () => {
    assert.throws(() => click());
    await assert.rejects(reply(dm.eventId), { code: 'unverified_target' });
  };
  const connector = host.connectors.connector;
  host.connectors.connector = () => ({ self: { id: 'ou_other12345678' } });
  await deny();
  host.connectors.connector = connector;
  for (const sql of [
    "UPDATE outbox SET status = 'UNCERTAIN'",
    "UPDATE outbox SET result_json = json_remove(result_json, '$.chat_id')",
    "UPDATE outbox SET result_json = json_set(result_json, '$.message_id', 'om_other12345678')",
    "UPDATE outbox SET payload_json = json_set(payload_json, '$.user_id', 'ou_other12345678')",
    "UPDATE cognition_journal SET detail_json = json_remove(detail_json, '$.larkDelivery')",
    "UPDATE lark_cards SET scope_json = json_set(scope_json, '$.instance', 'other')",
    "UPDATE lark_cards SET scope_json = json_set(scope_json, '$.conversation.tenant_id', 'second')",
  ]) {
    db.exec('SAVEPOINT evidence');
    try { db.exec(sql); await deny(); } finally { db.exec('ROLLBACK TO evidence; RELEASE evidence'); }
  }
  inbound('collision', { chatId, tenantKey: 'other' });
  await deny();
  assert.equal(sent.length, 1);
});

for (const enabled of [false, true]) {
  test(`a late echo verifies only the adjacent owner DM for that exact card (rules enabled: ${enabled})`, async t => {
    const { host, click, receive, save, reply, db, chatId, inbound, sent, call, message_id } =
      await firstOwnerCard(t, { legacy: true });
    db.exec("UPDATE cognition_journal SET detail_json = json_remove(detail_json, '$.larkDelivery')");
    if (enabled) await save();
    const dm = receive();
    // An ignored self-echo remains connector evidence, not a newer request.
    const echo = (id, senderId = 'ou_bot12345678') => host.store.ingest(chatEvent({
      chatId, chatType: 'p2p', messageId: id, messageType: 'interactive', senderType: 'app', senderId,
    }), 'ignored_sender').inbound;
    const reject = async decision => {
      assert.throws(() => click());
      await assert.rejects(reply(decision.eventId), { code: 'unverified_target' });
    };
    const other = inbound('other', { chatId, chatType: 'p2p', senderId: 'ou_different1234' });
    const original = echo(message_id);
    await reject(other);
    const remove = db.prepare('DELETE FROM connector_events WHERE seq = ?');
    remove.run(other.seq);
    remove.run(original.seq);
    const otherBot = echo(message_id, 'ou_otherbot1234');
    await reject(dm);
    remove.run(otherBot.seq);
    echo(message_id);
    const unrelated = echo('om_different1234');
    await reject(dm);
    remove.run(unrelated.seq);
    await assert.rejects(call('retract_message', { decision_id: dm.eventId, message_id }), { code: 'unverified_target' });
    assert.equal(sent.length, 1);
    assert.equal(click().conversationKey, dm.conversationKey);
    await reply(dm.eventId);
    assert.equal(sent.length, 2);
  });

  test(`a pre-policy owner card needs independent bot and DM evidence (rules enabled: ${enabled})`, async t => {
    const { host, click, receive, save, reply, db, chatId, inbound, sent, call, message_id, scope } =
      await firstOwnerCard(t, { legacy: true });
    // Main stored only notify and the decision in the journal. The provider
    // receipt has the chat and message IDs, but does not identify the bot.
    db.exec("UPDATE cognition_journal SET detail_json = json_remove(detail_json, '$.larkDelivery')");
    if (enabled) await save();
    assert.throws(() => click());
    const first = receive();
    await assert.rejects(reply(first.eventId), { code: 'unverified_target' });
    await assert.rejects(call('retract_message', { decision_id: first.eventId, message_id }), { code: 'unverified_target' });
    const original = inbound('echo', { chatId, chatType: 'p2p', messageId: message_id,
      messageType: 'interactive', senderType: 'app', senderId: 'ou_bot12345678' });
    const dm = inbound('laterDM', { chatId, chatType: 'p2p', senderId: first.senderId });
    const deny = async () => {
      assert.throws(() => click());
      await assert.rejects(reply(dm.eventId), { code: 'unverified_target' });
    };
    const connector = host.connectors.connector;
    host.connectors.connector = () => ({ self: { id: 'ou_different1234' } });
    await deny();
    host.connectors.connector = connector;
    assert.throws(() => click({ operator_id: 'ou_unrelated1234' }));
    for (const sql of [
      `INSERT INTO outbox(connector, action, idempotency_key, payload_json, caller, status, remote_message_id,
        result_json, created_at_ms, updated_at_ms) SELECT connector, action, 'duplicate', payload_json, caller,
        status, remote_message_id, result_json, created_at_ms, updated_at_ms FROM outbox LIMIT 1`,
      "UPDATE outbox SET status = 'UNCERTAIN'",
      "UPDATE outbox SET result_json = json_remove(result_json, '$.chat_id')",
      "UPDATE outbox SET result_json = json_set(result_json, '$.message_id', 'om_other12345678')",
      "UPDATE outbox SET result_json = json_set(result_json, '$.user_id', 'ou_other12345678')",
      "UPDATE outbox SET payload_json = json_set(payload_json, '$.user_id', 'ou_other12345678')",
      "UPDATE lark_cards SET scope_json = json_set(scope_json, '$.conversation.tenant_id', 'other')",
      "UPDATE cognition_journal SET detail_json = json_set(detail_json, '$.larkDelivery', null)",
      "UPDATE connector_events SET sender_type = 'user' WHERE seq = " + original.seq,
      "UPDATE connector_events SET tenant_key = 'other' WHERE seq = " + dm.seq,
    ]) {
      db.exec('SAVEPOINT evidence');
      try { db.exec(sql); await deny(); } finally { db.exec('ROLLBACK TO evidence; RELEASE evidence'); }
    }
    assert.equal(sent.length, 1);
    assert.equal(click().conversationKey, dm.conversationKey);
    await reply(dm.eventId);
    assert.equal(scope().conversation.type, 'group');
    assert.equal(sent.length, 2);
  });
}
