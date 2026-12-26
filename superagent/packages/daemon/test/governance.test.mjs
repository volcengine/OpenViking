// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Governance } from '../src/governance.mjs';
import { groupAccess, guardDelivery, redactExternal } from '../src/governance-policy.mjs';
import { ListenFile } from '../src/listen-config.mjs';
import { WorkerSettings } from '../src/worker-settings.mjs';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';
import { Store } from '../src/store.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { MessageInbox } from '../src/inbox.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const logger = { debug() {}, warn() {}, info() {}, error() {}, child() { return this; } };
const group = 'oc_internal0123456';
const saved = { displayName: '测试助理', role: '核对信息', styleTags: ['简洁'], standingRules: ['按授权执行', '复核后交付'],
  proactivity: 'mention_only', preferReactionAck: true, hideIntermediateToolNoise: true, workerSlots: 3, reservedSlots: 1,
  routerToolLimit: 6, internalAccess: 'delegate', whitelist: [group], mode: 'form' };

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
  const host = { config, store, connectors, actions, logger,
    listenFile: new ListenFile({ file: path.join(dataDir, 'listen.json') }),
    workerSettings: new WorkerSettings({ config, store }),
    async reloadSoulWhenIdle() {
      await host.busy;
      ctl.load(config);
    } };
  const ctl = new Governance(host);
  t.after(() => { ctl.stop(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const save = (change = {}) => ctl.save({ ...saved, expected: ctl.view().revision, ...change });
  const inbound = (id, opts = {}) => store.ingest(chatEvent({ chatId: group, chatType: 'group', external: false,
    messageId: 'om_case01234567' + id, ...opts })).inbound;
  const call = (name, input) => actions.call(name, input, { authority: 'runtime' });
  return { host, ctl, save, inbound, call };
}

test('web to desktop, matching file pair, original chat settings and exact raw Markdown survive', async t => {
  const { ctl, host, save } = fixture(t);
  fs.writeFileSync(ctl.files.listen, '{"names":["助手"],"chats":{"oc_old":"all"}}');
  const before = ctl.view();
  assert.equal(before.status, 'unconfigured');
  const pending = save();
  assert.equal(pending.status, 'pending');
  await ctl.pending;
  assert.equal(ctl.view().applied, true);
  assert.equal(host.config.soulText, fs.readFileSync(ctl.files.mirror, 'utf8'));
  assert.equal(host.config.soulText, fs.readFileSync(ctl.files.soul, 'utf8'));
  assert.deepEqual(host.listenFile.names(), ['助手']);
  assert.equal(JSON.parse(fs.readFileSync(ctl.files.listen)).chats.oc_old, 'all');
  assert.equal(ctl.handle({ ...saved, expected: before.revision }).status, 409);
  const raw = '# Custom\r\n\r\nUnmodified\r\n';
  save({ mode: 'markdown', soulMarkdown: raw, routerToolLimit: 2, workerSlots: 4, reservedSlots: 0 });
  await ctl.pending;
  assert.equal(host.config.soulText, raw);
  assert.equal(ctl.view().mode, 'markdown');
  assert.deepEqual(ctl.limits(), { slots: 4, reservedSlots: 0 });
  assert(host.actions.routerToolBudget instanceof RouterToolBudget);
  assert.equal(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, null);
  assert.equal(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, null);
  assert.match(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, /2 times/);
});

test('desktop commit does not interrupt busy work, stale edits conflict and partial saves preserve the previous session', async t => {
  const { ctl, host, save } = fixture(t);
  save();
  await ctl.pending;
  let finish;
  host.busy = new Promise(r => { finish = r; });
  const before = ctl.view();
  const json = JSON.parse(fs.readFileSync(ctl.files.policy));
  const next = host.config.soulText.replace('核对信息', '验证结果');
  fs.writeFileSync(ctl.files.soul, next);
  ctl.observe(true);
  assert.equal(ctl.view().status, 'invalid');
  assert.equal(host.config.soulText, before.soulMarkdown);
  fs.writeFileSync(ctl.files.mirror, next);
  json.role = '验证结果';
  json.updatedAt = new Date().toISOString();
  json.chatPolicies[1].access = 'observe_only';
  fs.writeFileSync(ctl.files.policy, JSON.stringify(json));
  assert.equal(ctl.handle({ ...saved, expected: before.revision }).status, 409);
  ctl.observe(true);
  assert.equal(ctl.view().status, 'pending');
  assert.equal(host.config.soulText, before.soulMarkdown);
  assert.equal(ctl.view().internalAccess, 'observe_only');
  assert.deepEqual(ctl.view().whitelist, [group]);
  finish();
  await ctl.pending;
  assert.equal(host.config.soulText, next);
  assert.equal(ctl.view().applied, true);
  fs.writeFileSync(ctl.files.policy, '{');
  ctl.observe(true);
  assert.equal(ctl.view().status, 'invalid');
  assert.equal(host.config.soulText, next);
});

test('invalid input does not write, including a smart policy without a judge', t => {
  const { ctl } = fixture(t);
  for (const bad of [{ reservedSlots: -1 }, { routerToolLimit: 21 }, { workerSlots: 13 }, { internalAccess: 'admin' },
    { whitelist: ['*'] }, { mode: 'markdown', soulMarkdown: '' }, { proactivity: 'silent_observer' }, { mode: 'form', role: '' }]) {
    assert.equal(ctl.handle({ ...saved, expected: ctl.view().revision, ...bad }).status, 400);
    assert(!fs.existsSync(ctl.files.policy));
  }
});

test('real task scheduler accepts only whitelisted internal group triggers and owner direct requests', async t => {
  const { host, save, inbound, call } = fixture(t);
  const { store, actions, config } = host;
  const seen = [];
  const executor = { start({ task }) { seen.push(task.id); return { done: new Promise(() => {}), stop() {} }; } };
  const inbox = new MessageInbox({ db: store.db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db: store.db, config, executor, inbox, lineFor: row => 'line ' + row.seq });
  actions.attachTasks(tasks, { runtime: () => 'codex', supports: () => true });
  save();
  const send = row => call('task', { action: 'create', trigger_ids: [row.eventId], title: '复核数据', note: '合成数据' });
  assert.equal((await send(inbound('a'))).data.task_id, 't1');
  const denied = row => assert.rejects(send(row), /cannot delegate/);
  await denied(inbound('b', { chatId: 'oc_other0123456' }));
  await denied(inbound('c', { external: true }));
  await denied(inbound('d', { external: undefined }));
  save({ internalAccess: 'observe_only' });
  await denied(inbound('e'));
  assert.equal((await send(inbound('f', { chatId: 'oc_owner0123456', chatType: 'p2p', senderId: 'ou_owner0123456' }))).data.task_id, 't2');
  assert.deepEqual(seen, ['t1', 't2']);
});

test('outbound Lark guard protects the actual connector, blocks cross-chat and interim output, redacts before sending', async t => {
  const { host, save, inbound, call } = fixture(t);
  save();
  const row = inbound('x', { external: true });
  const deliver = (props = {}) => call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: '联系 a@example.test 13812345678', ...props });
  await assert.rejects(deliver({ interim: true }), /group policy/);
  await assert.rejects(call('reply_message', { decision_id: row.eventId, message_id: row.messageId, file_key: 'file_v2_synthetic' }), /group policy/);
  assert.equal(host.connectors.calls.length, 0);
  await deliver();
  const sent = host.connectors.calls.at(-1).input.content.text;
  assert.doesNotMatch(sent, /a@example|13812345678/);
  assert.match(sent, /已隐藏/);
  assert.equal(groupAccess(saved, row), 'external_redacted');
  assert.equal(guardDelivery(saved, { event: row, connector: 'lark', chatId: 'oc_another' }), 'other_chat');
  assert.doesNotMatch(redactExternal('https://example.test/x 内部资料 预算'), /example\.test|预算/);
});
