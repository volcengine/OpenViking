// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OVSessionClient } from '../src/ov-session-context.mjs';
import { fakeOV } from './ov-server-fixture.mjs';
import { loadSoul, OV_SOUL_URI, LEGACY_OV_SOUL_URI } from '../src/conversation-policy.mjs';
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
const scope = { connectorInstance: 'lark', tenantKey: 'tenant', chatId: group };
const saved = { displayName: '测试助理', role: '核对信息', styleTags: ['简洁'], standingRules: ['按授权执行', '复核后交付'],
  proactivity: 'mention_only', preferReactionAck: true, hideIntermediateToolNoise: true, workerSlots: 3, reservedSlots: 1,
  routerToolLimit: 6, internalAccess: 'delegate', whitelist: [scope], mode: 'form' };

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
  host.document = config.soulText;
  host.writes = [];
  actions.ovClient = { read: async () => host.document };
  actions.ovToolClient = () => ({ async write({ uri, content }) { host.writes.push(uri); host.document = content; } });
  const ctl = new Governance(host);
  t.after(() => { ctl.stop(); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const persona = (change = {}) => ctl.savePersona({ ...saved, expected: ctl.view().revision, ...change });
  const save = (change = {}) => ctl.save({ ...saved, action: 'permissions', permissionsEnabled: true, expected: ctl.view().revision, ...change });
  const inbound = (id, opts = {}) => store.ingest(chatEvent({ chatId: group, chatType: 'group', external: false,
    messageId: 'om_case01234567' + id, ...opts })).inbound;
  const call = (name, input) => actions.call(name, input, { authority: 'runtime' });
  return { host, ctl, save, persona, inbound, call };
}

test('persona uses the existing OpenViking URI and leaves listening and group access untouched', async t => {
  const { ctl, host, persona } = fixture(t);
  const uri = host.config.soulUri;
  const original = '{"*":"mention","names":["助手"],"chats":{"oc_old":"all"}}';
  fs.writeFileSync(ctl.files.listen, original);
  const before = ctl.view();
  let finish;
  host.busy = new Promise(resolve => { finish = resolve; });
  const pending = await persona();
  assert.equal(pending.sections.persona, 'pending');
  assert.equal(pending.sections.behavior, 'unchanged');
  assert.equal(pending.sections.permissions, 'disabled');
  assert.equal(host.config.governance, null);
  assert.equal(host.config.soulText, '旧正文');
  assert.deepEqual(host.writes, [uri]);
  assert.equal(fs.readFileSync(ctl.files.listen, 'utf8'), original);
  for (const file of [ctl.files.policy, ctl.files.soul, ctl.files.mirror, ctl.files.groups]) assert(!fs.existsSync(file));
  assert.equal((await ctl.handle({ ...saved, action: 'persona', expected: before.revision })).status, 409);
  finish();
  await ctl.pending;
  assert.equal(host.config.soulUri, uri);
  assert.equal(host.config.soulText, host.document);
  assert.equal(ctl.view().sections.persona, 'applied');
  assert.equal(ctl.view().mode, 'form');
  assert.deepEqual(ctl.view().standingRules, saved.standingRules);
});

test('a manifest with no explicit URI keeps its root or resolved legacy source, even across a restart', async t => {
  for (const source of [OV_SOUL_URI, LEGACY_OV_SOUL_URI]) {
    const { host } = fixture(t);
    const config = host.config;
    delete config.soulUri;
    config.manifestPath = path.join(config.workspace, 'config.json');
    const entry = { id: config.instanceId, channel: 'lark', connectors: ['lark'], displayName: config.agentName,
      port: 3738, profile: 'qa-primary', dataDir: config.dataDir, workspace: path.join(config.workspace, 'work'),
      ovConfig: path.join(config.workspace, 'ov.json'), model: 'codex:' };
    const manifest = { version: 1, env: {}, defaultInstance: 'primary', agents: [entry] };
    fs.writeFileSync(config.manifestPath, JSON.stringify(manifest));
    host.actions.ovClient.read = async uri => uri === source ? host.document : '';
    const ctl = new Governance(host);
    host.reloadSoulWhenIdle = async () => ctl.load(config);
    await loadSoul(config, host.actions.ovClient);
    ctl.prime();
    const before = (await ctl.handle()).body;
    const invalid = await ctl.handle({ ...saved, displayName: 'a'.repeat(41), action: 'persona', expected: before.revision });
    assert.equal(invalid.status, 400);
    assert.deepEqual(host.writes, []);
    const result = await ctl.handle({ ...saved, action: 'persona', expected: before.revision });
    assert.equal(result.status, 200);
    await ctl.pending;
    assert.deepEqual(host.writes, [source]);
    const persisted = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')).agents[0];
    assert.equal(persisted.displayName, saved.displayName);
    assert(!Object.hasOwn(persisted, 'soulUri'));
    delete config.soulUri;
    config.soulText = '';
    await loadSoul(config, host.actions.ovClient);
    new Governance(host).prime();
    assert.equal(config.soulUri, source);
    assert.equal(config.soulText, host.document);
    assert.equal(config.governance, null);
  }
});

test('the actual OV clients preserve a custom URI and re-read external edits before allowing a save', async t => {
  const { ctl, host, persona } = fixture(t);
  const ov = await fakeOV(t);
  const uri = 'viking://~/memories/team/role.md';
  const canonical = 'viking://user/owner/memories/team/role.md';
  const configPath = path.join(host.config.workspace, 'ov.json');
  fs.writeFileSync(configPath, JSON.stringify({ url: ov.url, api_key: 'example' }));
  host.config.soulUri = uri;
  host.config.openVikingConfigPath = configPath;
  host.actions.ovClient = new OVSessionClient(configPath);
  delete host.actions.ovToolClient;
  ov.state.files.set(canonical, host.config.soulText);
  const first = (await ctl.handle()).body;
  ov.state.files.set(canonical, 'external');
  const result = await ctl.handle({ ...saved, action: 'persona', expected: first.revision });
  assert.equal(result.status, 409);
  const fresh = (await ctl.handle()).body;
  assert.equal(fresh.soulMarkdown, 'external');
  assert.equal(fresh.sections.persona, 'external');
  assert.equal(host.config.soulText, '旧正文');
  await persona({ mode: 'markdown', soulMarkdown: '# Custom\r\n' });
  await ctl.pending;
  assert.equal(host.config.soulUri, uri);
  assert.equal(ov.state.files.get(canonical), '# Custom\r\n');
  assert.equal((await ctl.handle()).body.sections.persona, 'applied');
  assert.equal(ov.state.requests.filter(r => r.route === 'POST /api/v1/content/write').length, 1);
  assert(!fs.existsSync(ctl.files.policy));
});

test('OpenViking errors cannot redirect a write to local storage', async t => {
  const { host, ctl, persona } = fixture(t);
  host.actions.ovClient.read = async () => { throw new Error('offline'); };
  assert.equal((await ctl.handle()).body.sections.persona, 'unavailable');
  await assert.rejects(persona(), /soul_unavailable/);
  assert(!fs.existsSync(ctl.files.soul));
  assert(!fs.existsSync(ctl.files.policy));
  assert.deepEqual(host.writes, []);
});

test('a custom local file keeps exact Markdown through quota and behavior changes', async t => {
  const { host, ctl, persona, save } = fixture(t);
  const source = path.join(host.config.workspace, 'custom.md');
  host.config.soulUri = source;
  fs.writeFileSync(source, host.config.soulText);
  const raw = '# Custom\r\n\r\nUnmodified\r\n';
  await persona({ mode: 'markdown', soulMarkdown: raw });
  await ctl.pending;
  fs.writeFileSync(ctl.files.listen, '{"names":["助手"],"chats":{"oc_old":"all"}}');
  ctl.observe(true);
  save({ action: 'behavior', proactivity: 'proactive' });
  save({ action: 'limits', workerSlots: 4, reservedSlots: 0, routerToolLimit: 2 });
  assert.equal(host.config.soulUri, source);
  assert.equal(fs.readFileSync(source, 'utf8'), raw);
  assert.equal(host.config.governance, null);
  assert.equal(ctl.view().mode, 'markdown');
  assert.deepEqual(host.listenFile.names(), ['助手']);
  assert.equal(JSON.parse(fs.readFileSync(ctl.files.listen)).chats.oc_old, 'all');
  assert.deepEqual(ctl.limits(), { slots: 4, reservedSlots: 0 });
  assert(host.actions.routerToolBudget instanceof RouterToolBudget);
  for (let i = 0; i < 2; i++) assert.equal(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, null);
  assert.match(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, /2 times/);
  fs.writeFileSync(source, 'external edit');
  await assert.rejects(persona(), /router_settings_changed/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'external edit');
});

test('explicit access survives unrelated saves, disable and restart without losing the allowlist', async t => {
  const { host, ctl, save, persona, inbound } = fixture(t);
  inbound('known');
  save();
  const groupText = fs.readFileSync(ctl.files.groups, 'utf8');
  const policy = fs.readFileSync(ctl.files.policy, 'utf8');
  await persona();
  await ctl.pending;
  assert.equal(fs.readFileSync(ctl.files.policy, 'utf8'), policy);
  save({ action: 'behavior', internalAccess: 'observe_only', whitelist: [], permissionsEnabled: false });
  assert.equal(host.config.governance.internalAccess, 'delegate');
  assert.equal(fs.readFileSync(ctl.files.groups, 'utf8'), groupText);
  save({ permissionsEnabled: false });
  const restarted = new Governance(host);
  restarted.prime();
  assert.equal(host.config.governance, null);
  assert.deepEqual(restarted.view().whitelist, [scope]);
  assert.equal(restarted.view().internalAccess, 'delegate');
  assert.equal(ctl.handle({ ...saved, expected: ctl.view().revision }).status, 400);
});

test('legacy IDs bind only once to unique local history, ambiguous and unknown IDs await explicit selection', t => {
  const { host, ctl, inbound, save } = fixture(t);
  const old = [group, 'oc_conflict', 'oc_unseen', 'oc_missing'];
  inbound('known');
  inbound('first', { chatId: old[1] });
  inbound('second', { chatId: old[1], tenantKey: 'second' });
  inbound('missing', { chatId: old[3], tenantKey: '-' });
  fs.writeFileSync(ctl.files.groups, JSON.stringify(old));
  fs.writeFileSync(ctl.files.policy, JSON.stringify({ version: 2, internalAccess: 'delegate', permissionsEnabled: true }));
  ctl.prime();
  const expected = [scope, ...old.slice(1)];
  assert.deepEqual(ctl.view().whitelist, expected);
  const policy = host.config.governance;
  assert.equal(groupAccess(policy, inbound('same')), 'delegate');
  for (const row of [inbound('other', { tenantKey: 'second' }), inbound('unknown', { chatId: old[2] }),
    inbound('ambiguous', { chatId: old[1] }), inbound('no-tenant', { tenantKey: '-' })]) {
    assert.equal(groupAccess(policy, row), 'observe_only');
  }
  save({ action: 'behavior' });
  assert.equal(fs.readFileSync(ctl.files.groups, 'utf8'), JSON.stringify(old));
  const restarted = new Governance(host);
  restarted.prime();
  assert.deepEqual(restarted.view().whitelist, expected);
  const selected = { ...scope, chatId: old[1], tenantKey: 'second' };
  const next = [scope, selected, ...old.slice(2)];
  save({ whitelist: next });
  assert.deepEqual(JSON.parse(fs.readFileSync(ctl.files.groups)), next);
  assert.equal(groupAccess(host.config.governance, inbound('new', selected)), 'delegate');
  assert.equal(groupAccess(host.config.governance, inbound('not-selected', { chatId: old[1] })), 'observe_only');
});

test('new grants require an exact known internal group, with no ambiguous or malformed fallback', t => {
  const { ctl, inbound, save } = fixture(t);
  inbound('known');
  inbound('other', { tenantKey: 'second', external: true });
  inbound('no-proof', { tenantKey: 'third', external: undefined });
  const { groups } = ctl.handle({ action: 'group_scopes', chatIds: [group] }).body;
  assert.deepEqual(groups.map(g => [g.tenantKey, g.external]).sort(), [['second', true], ['tenant', false], ['third', null]]);
  for (const whitelist of [[group], [scope, { ...scope }], [{ ...scope, tenantKey: '-' }], [{ ...scope, tenantKey: 'unseen' }],
    [{ ...scope, tenantKey: 'second' }], [{ ...scope, tenantKey: 'third' }], [{ ...scope, extra: true }]]) {
    assert.throws(() => save({ whitelist }), /invalid_governance/);
  }
  save();
  const previous = fs.readFileSync(ctl.files.groups, 'utf8');
  fs.writeFileSync(ctl.files.groups, JSON.stringify([{ ...scope, tenantKey: null }]));
  ctl.observe();
  assert.equal(ctl.view().status, 'invalid');
  fs.writeFileSync(ctl.files.groups, previous);
  ctl.observe(true);
  assert.equal(ctl.view().status, 'applied');
});

test('replies cannot use a decision from another tenant with the same chat ID', async t => {
  const { host, inbound, save, call } = fixture(t);
  const a = inbound('a');
  const b = inbound('b', { tenantKey: 'second' });
  save({ whitelist: [scope, { ...scope, tenantKey: 'second' }] });
  await assert.rejects(call('reply_message', { decision_id: b.eventId, message_id: a.messageId, markdown: 'test' }), /group policy/);
  assert.equal(host.connectors.calls.length, 0);
});

test('startup rejects corrupt or incomplete policy and a hot reload fails closed until repaired', t => {
  const { ctl, host, save, inbound } = fixture(t);
  inbound('known');
  save();
  const valid = fs.readFileSync(ctl.files.policy, 'utf8');
  for (const broken of ['{', '{}', '{"version":2}', '{"version":2,"permissionsEnabled":"false"}']) {
    fs.writeFileSync(ctl.files.policy, broken);
    ctl.observe();
    assert.equal(ctl.view().status, 'invalid');
    assert.equal(host.config.governance.invalid, true);
    const restarted = new Governance(host);
    assert.throws(() => restarted.prime(), /Invalid SuperAgent/);
    assert.equal(groupAccess(host.config.governance, { source: 'lark', chatType: 'group', chatId: group, external: true }), 'observe_only');
    fs.writeFileSync(ctl.files.policy, valid);
    ctl.observe(true);
    assert.equal(ctl.view().sections.permissions, 'applied');
  }
  fs.unlinkSync(ctl.files.groups);
  assert.throws(() => new Governance(host).prime(), /Invalid SuperAgent/);
  fs.writeFileSync(ctl.files.groups, '[]');
  fs.unlinkSync(ctl.files.policy);
  assert.throws(() => new Governance(host).prime(), /Invalid SuperAgent/);
});

test('a legacy desktop pair must be consistent, and a busy router defers the persona only', async t => {
  const { ctl, host } = fixture(t);
  host.config.soulUri = ctl.files.soul;
  fs.mkdirSync(path.dirname(ctl.files.mirror), { recursive: true });
  const policy = { ...saved, chatPolicies: [
    { id: 'owner-dm', source: 'lark', chatType: 'p2p', access: 'owner_full' },
    { id: 'internal-whitelist', source: 'lark', chatType: 'group', access: 'delegate' },
    { id: 'external-groups', source: 'lark', chatType: 'external_group', external: true, access: 'external_redacted' },
  ] };
  fs.writeFileSync(ctl.files.policy, JSON.stringify(policy));
  fs.writeFileSync(ctl.files.groups, JSON.stringify([group]));
  fs.writeFileSync(ctl.files.listen, '{"*":"mention"}');
  fs.writeFileSync(ctl.files.soul, 'old');
  fs.writeFileSync(ctl.files.mirror, 'old');
  ctl.prime();
  let finish;
  host.busy = new Promise(r => { finish = r; });
  fs.writeFileSync(ctl.files.soul, 'new');
  ctl.observe(true);
  assert.equal(ctl.view().status, 'invalid');
  assert.throws(() => new Governance(host).prime(), /Invalid SuperAgent/);
  fs.writeFileSync(ctl.files.mirror, 'new');
  policy.chatPolicies[1].access = 'observe_only';
  fs.writeFileSync(ctl.files.policy, JSON.stringify(policy));
  ctl.observe(true);
  assert.equal(ctl.view().sections.persona, 'pending');
  assert.equal(ctl.view().sections.permissions, 'applied');
  assert.equal(host.config.soulText, 'old');
  assert.equal(ctl.view().internalAccess, 'observe_only');
  assert.deepEqual(ctl.view().whitelist, [group]);
  finish();
  await ctl.pending;
  assert.equal(host.config.soulText, 'new');
  assert.equal(ctl.view().applied, true);
});

test('invalid input does not write, including smart without a judge', async t => {
  const { ctl, persona, save } = fixture(t);
  for (const bad of [{ action: 'limits', reservedSlots: -1 }, { action: 'limits', routerToolLimit: 21 },
    { action: 'limits', workerSlots: 13 }, { action: 'limits', reservedSlots: 5 }, { internalAccess: 'admin' }, { whitelist: ['*'] },
    { action: 'behavior', proactivity: 'silent_observer' }, { permissionsEnabled: 'yes' }]) {
    assert.throws(() => save(bad));
  }
  await assert.rejects(persona({ mode: 'markdown', soulMarkdown: '' }));
  await assert.rejects(persona({ mode: 'form', role: '' }));
  assert(!fs.existsSync(ctl.files.policy));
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
  save();
  const send = row => call('task', { action: 'create', trigger_ids: [row.eventId], title: '复核数据', note: '合成数据' });
  inbound('confirmed');
  assert.equal((await send(inbound('a', { external: undefined }))).data.task_id, 't1');
  const denied = row => assert.rejects(send(row), /cannot delegate/);
  await denied(inbound('b', { chatId: 'oc_other0123456' }));
  const other = inbound('second', { tenantKey: 'second' });
  await denied(other);
  await denied(inbound('connector', { connectorInstance: 'other' }));
  save({ whitelist: [scope, { ...scope, tenantKey: 'second' }] });
  await assert.rejects(call('task', { action: 'create', follows: 't1', trigger_ids: [other.eventId], title: '另一租户' }), /another conversation/);
  await assert.rejects(call('task', { action: 'route', task_id: 't1', role: 'context', trigger_ids: [other.eventId] }), /another conversation/);
  save();
  const beforeChange = inbound('before-change');
  await denied(inbound('c', { external: true }));
  await denied(beforeChange);
  await denied(inbound('d', { external: undefined }));
  save({ internalAccess: 'observe_only' });
  await denied(inbound('e'));
  assert.equal((await send(inbound('f', { chatId: 'oc_owner0123456', chatType: 'p2p', senderId: 'ou_owner0123456' }))).data.task_id, 't2');
  assert.deepEqual(seen, ['t1', 't2']);
});

test('an explicit observation for another tenant cannot remove protection from the reply', async t => {
  const { host, save, inbound, call } = fixture(t);
  inbound('known');
  save();
  inbound('first', { external: true });
  const row = inbound('reply', { external: undefined });
  inbound('other-tenant', { tenantKey: 'other', external: false, threadId: 'other-thread' });
  await call('reply_message', { decision_id: row.eventId, message_id: row.messageId, markdown: 'a@example.test' });
  assert.doesNotMatch(host.connectors.calls.at(-1).input.content.text, /a@example/);
});

test('outbound Lark guard protects the actual connector, blocks cross-chat and interim output, redacts before sending', async t => {
  const { host, save, inbound, call } = fixture(t);
  inbound('known');
  save();
  inbound('external', { external: true });
  save({ action: 'behavior' });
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
