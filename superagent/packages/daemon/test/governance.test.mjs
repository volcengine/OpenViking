// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OVSessionClient } from '../src/ov-session-context.mjs';
import { fakeOV } from './ov-server-fixture.mjs';
import { loadSoul, rolePresetText, OV_SOUL_URI, LEGACY_OV_SOUL_URI } from '../src/conversation-policy.mjs';
import { Governance } from '../src/governance.mjs';
import { ListenFile } from '../src/listen-config.mjs';
import { RouterToolBudget } from '../src/router-tool-budget.mjs';
import { Store } from '../src/store.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const logger = { debug() {}, warn() {}, info() {}, error() {}, child() { return this; } };
const saved = { displayName: '测试助理', role: '核对信息', styleTags: ['简洁'], standingRules: ['按授权执行', '复核后交付'],
  proactivity: 'mention_only', hideIntermediateToolNoise: true,
  routerToolLimit: 6, mode: 'form' };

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
    async reloadSoulWhenIdle() {
      await host.busy;
      await ctl.load(config);
    } };
  host.document = config.soulText;
  host.writes = [];
  actions.ovClient = { read: async () => host.document };
  actions.ovToolClient = () => ({ async write({ uri, content }) { host.writes.push(uri); host.document = content; } });
  const ctl = new Governance(host);
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const persona = (change = {}) => ctl.savePersona({ ...saved, expected: ctl.view().revision, ...change });
  const save = change => ctl.save({ ...saved, expected: ctl.view().revision, ...change });
  return { host, ctl, persona, save };
}

test('behavior saves only the output preference and leaves the tool limit alone', async t => {
  const { host, ctl } = fixture(t);
  await ctl.save({ action: 'limits', expected: ctl.view().revision, routerToolLimit: 9 });
  for (const quiet of [true, false]) {
    const result = await ctl.handle({ action: 'behavior', expected: ctl.view().revision,
      proactivity: 'mention_only', hideIntermediateToolNoise: quiet });
    assert.equal(result.status, 200);
    const behavior = { hideIntermediateToolNoise: quiet };
    assert.deepEqual(host.config.groupPreferences, behavior);
    assert.deepEqual(JSON.parse(fs.readFileSync(ctl.file)), { behavior, routerToolLimit: 9 });
    const restored = new Governance(host);
    restored.start();
    assert.equal(restored.view().hideIntermediateToolNoise, quiet);
  }
});

function fallback(t) {
  const { host } = fixture(t);
  const { config, actions } = host;
  config.soulUri = OV_SOUL_URI;
  config.soulText = '';
  const files = new Map([[OV_SOUL_URI, ''], [LEGACY_OV_SOUL_URI, 'historical']]);
  actions.ovClient.read = async uri => files.get(uri) ?? '';
  actions.ovToolClient = () => ({ async write({ uri, content }) { host.writes.push(uri); files.set(uri, content); } });
  const ctl = new Governance(host);
  host.reloadSoulWhenIdle = () => ctl.load(config);
  const save = page => ctl.handle({ ...saved, action: 'persona', expected: page.revision, mode: 'markdown', soulMarkdown: 'edited' });
  return { host, ctl, files, save };
}

test('the saved revision survives idle activation in either direction and rejects a new edit', async t => {
  for (const toDefault of [false, true]) {
    const { host, ctl, files, save } = fallback(t);
    if (toDefault) {
      await ctl.load(host.config);
      files.set(OV_SOUL_URI, 'default is back');
    }
    const target = toDefault ? OV_SOUL_URI : LEGACY_OV_SOUL_URI;
    const page = (await ctl.handle()).body;
    assert.notEqual(host.config.soulUri, target);
    const saved = await save(page);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.sections.persona, 'pending');
    await ctl.pending;
    const applied = ctl.view();
    assert.equal(applied.sections.persona, 'applied');
    assert.equal(host.config.soulUri, target);
    assert.equal(applied.revision, saved.body.revision);
    assert.equal((await ctl.handle()).body.revision, saved.body.revision);

    files.set(target, 'concurrent edit');
    assert.equal((await save(saved.body)).status, 409);
    assert.equal(files.get(target), 'concurrent edit');
    assert.deepEqual(host.writes, [target]);
  }
});

test('a late legacy fallback previews, edits and reloads the resolved document', async t => {
  const { host, ctl, files, save } = fallback(t);
  const page = (await ctl.handle()).body;
  assert.equal(page.sections.persona, 'external');
  assert.equal(page.soulMarkdown, 'historical');
  assert.equal(host.config.soulUri, OV_SOUL_URI);
  assert.equal((await save(page)).status, 200);
  await ctl.pending;
  assert.deepEqual(host.writes, [LEGACY_OV_SOUL_URI]);
  assert.equal(files.get(OV_SOUL_URI), '');
  assert.equal(host.config.soulUri, LEGACY_OV_SOUL_URI);
  assert.equal(host.config.soulText, 'edited');
  assert.equal((await ctl.handle()).body.sections.persona, 'applied');
});

test('identical text at a new address invalidates old revisions, including after startup fallback', async t => {
  for (const startup of [true, false]) {
    const { host, ctl, files, save } = fallback(t);
    if (startup) await loadSoul(host.config, host.actions.ovClient);
    const legacy = (await ctl.handle()).body;
    files.set(OV_SOUL_URI, legacy.soulMarkdown);
    assert.equal((await save(legacy)).status, 409);
    const primary = (await ctl.handle()).body;
    assert.notEqual(primary.revision, legacy.revision);
    assert.equal((await save(legacy)).status, 409);
    assert.deepEqual(host.writes, []);
    assert.equal((await save(primary)).status, 200);
    await ctl.pending;
    assert.deepEqual(host.writes, [OV_SOUL_URI]);
    assert.equal(host.config.soulUri, OV_SOUL_URI);
    assert.equal(host.config.soulText, 'edited');
    assert.equal(files.get(LEGACY_OV_SOUL_URI), 'historical');
  }
});

test('a missing default can fall back, but a service failure or a racing default blocks writes', async t => {
  const { host, ctl, files, save } = fallback(t);
  files.delete(OV_SOUL_URI);
  host.actions.ovClient.read = async uri => {
    if (!files.has(uri)) throw Object.assign(new Error('missing'), { httpStatus: 404 });
    return files.get(uri);
  };
  const page = (await ctl.handle()).body;
  assert.equal(page.soulMarkdown, 'historical');
  host.actions.ovClient.read = async uri => {
    if (uri === LEGACY_OV_SOUL_URI) files.set(OV_SOUL_URI, 'new');
    return files.get(uri);
  };
  assert.equal((await save(page)).status, 409);
  host.actions.ovClient.read = async uri => {
    if (uri === OV_SOUL_URI) throw Object.assign(new Error('forbidden'), { httpStatus: 403 });
    return files.get(uri);
  };
  assert.equal((await save(page)).body.error, 'soul_unavailable');
  assert.deepEqual(host.writes, []);
});

test('when both addresses are empty a new Soul goes to the default', async t => {
  const { host, ctl, files, save } = fallback(t);
  files.set(LEGACY_OV_SOUL_URI, '  ');
  const page = (await ctl.handle()).body;
  assert.equal((await save(page)).status, 200);
  await ctl.pending;
  assert.deepEqual(host.writes, [OV_SOUL_URI]);
  assert.equal(files.get(LEGACY_OV_SOUL_URI), '  ');
  assert.equal(host.config.soulUri, OV_SOUL_URI);
  assert.equal(host.config.soulText, 'edited');
});

test('a blank fallback never authorizes overwriting a newly populated default', async t => {
  const { host, ctl, files, save } = fallback(t);
  files.set(LEGACY_OV_SOUL_URI, '');
  const page = (await ctl.handle()).body;
  host.actions.ovClient.read = async uri => {
    if (uri === LEGACY_OV_SOUL_URI) files.set(OV_SOUL_URI, 'external');
    return files.get(uri);
  };
  assert.equal((await save(page)).status, 409);
  assert.deepEqual(host.writes, []);
});

test('an older preview and a second editor cannot redirect an in-flight save', async t => {
  const { host, ctl, files, save } = fallback(t);
  const first = Promise.withResolvers();
  const read = host.actions.ovClient.read;
  host.actions.ovClient.read = () => first.promise;
  const stale = ctl.handle();
  host.actions.ovClient.read = read;
  const page = (await ctl.handle()).body;
  first.resolve('old root');
  await stale;
  assert.equal(ctl.view().revision, page.revision);
  const delayed = Promise.withResolvers();
  host.actions.ovClient.read = uri => uri === LEGACY_OV_SOUL_URI ? delayed.promise : read(uri);
  const pending = save(page);
  assert.equal((await save(page)).status, 409);
  files.set(LEGACY_OV_SOUL_URI, 'external');
  delayed.resolve(files.get(LEGACY_OV_SOUL_URI));
  assert.equal((await pending).status, 409);
  assert.deepEqual(host.writes, []);
});

test('the OV clients can save to a late fallback after HTTP 404 without creating a default', async t => {
  const { host, ctl, save } = fallback(t);
  const ov = await fakeOV(t);
  const configPath = path.join(host.config.workspace, 'ov.json');
  fs.writeFileSync(configPath, JSON.stringify({ url: ov.url, api_key: 'example' }));
  host.config.openVikingConfigPath = configPath;
  host.actions.ovClient = new OVSessionClient(configPath);
  delete host.actions.ovToolClient;
  const historical = 'viking://user/owner/memories/soul.md';
  ov.state.files.set(historical, 'historical');
  const page = (await ctl.handle()).body;
  assert.equal(page.soulMarkdown, 'historical');
  assert.equal((await save(page)).status, 200);
  await ctl.pending;
  assert.equal(host.config.soulText, 'edited');
  assert.equal(ov.state.files.get(historical), 'edited');
  assert(!ov.state.files.has('viking://user/owner/SOUL.md'));
  assert.equal(ov.state.requests.filter(r => r.route === 'POST /api/v1/content/write').length, 1);
});

test('an explicit historical URI stays pinned even when the default exists', async t => {
  const { host } = fixture(t);
  const ctl = new Governance(host);
  host.reloadSoulWhenIdle = () => ctl.load(host.config);
  const reads = [];
  host.actions.ovClient.read = async uri => { reads.push(uri); return host.document; };
  const page = (await ctl.handle()).body;
  assert.equal((await ctl.handle({ ...saved, action: 'persona', expected: page.revision })).status, 200);
  await ctl.pending;
  assert.deepEqual([...new Set(reads)], [LEGACY_OV_SOUL_URI]);
  assert.deepEqual(host.writes, [LEGACY_OV_SOUL_URI]);
  assert.equal(host.config.soulText, host.document);
});

test('persona uses the existing OpenViking URI and leaves the listen file untouched', async t => {
  const { ctl, host, persona } = fixture(t);
  const uri = host.config.soulUri;
  const original = '{"*":"mention","names":["助手"],"chats":{"oc_old":"all"}}';
  fs.writeFileSync(host.listenFile.path, original);
  const before = ctl.view();
  let finish;
  host.busy = new Promise(resolve => { finish = resolve; });
  const pending = await persona();
  assert.equal(pending.sections.persona, 'pending');
  assert.equal(pending.sections.behavior, 'unchanged');
  assert.equal(host.config.soulText, '旧正文');
  assert.deepEqual(host.writes, [uri]);
  assert.equal(fs.readFileSync(host.listenFile.path, 'utf8'), original);
  assert(!fs.existsSync(ctl.file));
  assert.equal((await ctl.handle({ ...saved, action: 'persona', expected: before.revision })).status, 409);
  finish();
  await ctl.pending;
  assert.equal(host.config.soulUri, uri);
  assert.equal(host.config.soulText, host.document);
  assert.equal(ctl.view().sections.persona, 'applied');
  assert.equal(ctl.view().mode, 'form');
  assert.deepEqual(ctl.view().standingRules, saved.standingRules);
});

test('form edits preserve multiline reply guidance separately from writing style and rules', async t => {
  const { host, ctl, persona } = fixture(t);
  const guidance = '### 私聊\n- 用中文，简短回答。  \n\n### 群聊\n- Wait / ask first.\n\n### 通用原则\n' + '保留原文。'.repeat(40);
  const section = '\n\n## 回复与沟通策略\n\n' + guidance;
  const original = '# 测试助理\n\n## 角色定位\n核对信息\n\n## 表达风格\n简洁' + section
    + '\n\n## 常驻行为约束 (Standing Rules)\n- 按授权执行\n- 复核后交付\n';
  host.document = original;
  host.config.agentName = saved.displayName;
  const page = (await ctl.handle()).body;
  assert.equal(page.sections.persona, 'external');
  assert.equal(page.mode, 'form');
  assert.deepEqual(page.styleTags, saved.styleTags);
  assert.deepEqual(page.standingRules, saved.standingRules);
  assert.equal(page.replyGuidance, guidance);
  assert.deepEqual(host.writes, []);

  await assert.rejects(persona(), /invalid_governance/);
  const edited = await persona({ ...page, role: 'Review' });
  await ctl.pending;
  assert.equal(host.document, original.replace('核对信息', 'Review'));
  assert.equal(ctl.view().revision, edited.revision);
  assert.equal(ctl.view().sections.persona, 'applied');

  await persona({ replyGuidance: 'New guidance' });
  await ctl.pending;
  assert.equal(host.document, original.replace(guidance, 'New guidance'));
  await persona({ replyGuidance: '' });
  await ctl.pending;
  assert.equal(host.document, original.replace(section, ''));
  assert.equal(ctl.view().replyGuidance, '');
});

test('unknown or repeated sections and shipped Souls stay editable as exact Markdown', async t => {
  const { ctl, host, persona } = fixture(t);
  const prefix = '# 测试助理\n\n## 角色定位\n核对信息\n\n## 表达风格\n简洁\n\n';
  const suffix = '\n\n## 常驻行为约束 (Standing Rules)\n- 复核后交付\n';
  const replies = '## 回复与沟通策略\n\nText';
  for (const raw of [rolePresetText('colleague'), rolePresetText('qa'), prefix + '## 自定义\n\nText' + suffix,
    prefix + replies + '\n\n' + replies + suffix, prefix + replies + '\n\n## More\n\nText' + suffix,
    prefix + 'two\nlines' + suffix]) {
    await persona({ mode: 'markdown', soulMarkdown: raw });
    await ctl.pending;
    const page = ctl.view();
    assert.equal(page.mode, 'markdown');
    assert.equal(page.soulMarkdown, raw);
    assert.equal(page.replyGuidance, '');
    assert.deepEqual(page.styleTags, []);
    assert.equal(host.document, raw);
  }
});

test('form validation rejects injected sections, invalid guidance and an oversized Soul before writing', async t => {
  const { host, persona } = fixture(t);
  for (const replyGuidance of [null, 1, ['text'], 'bad\0value', 'text\n## New section', '界'.repeat(16384)]) {
    await assert.rejects(persona({ replyGuidance }), /invalid_governance/);
  }
  assert.deepEqual(host.writes, []);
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
    ctl.start();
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
    new Governance(host).start();
    assert.equal(config.soulUri, source);
    assert.equal(config.soulText, host.document);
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
  assert(!fs.existsSync(ctl.file));
});

test('OpenViking errors cannot redirect a write to local storage', async t => {
  const { host, ctl, persona } = fixture(t);
  host.actions.ovClient.read = async () => { throw new Error('offline'); };
  assert.equal((await ctl.handle()).body.sections.persona, 'unavailable');
  await assert.rejects(persona(), /soul_unavailable/);
  assert(!fs.existsSync(path.join(host.config.dataDir, 'SOUL.md')));
  assert(!fs.existsSync(ctl.file));
  const limits = await ctl.handle({ action: 'limits', expected: ctl.view().revision, routerToolLimit: 9 });
  assert.equal(limits.status, 200);
  assert.equal(limits.body.routerToolLimit, 9);
  assert.equal(limits.body.sections.persona, 'unavailable');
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
  fs.writeFileSync(host.listenFile.path, '{"names":["助手"],"chats":{"oc_old":"all"}}');
  await save({ action: 'behavior', proactivity: 'proactive' });
  await save({ action: 'limits', routerToolLimit: 2 });
  assert.equal(host.config.soulUri, source);
  assert.equal(fs.readFileSync(source, 'utf8'), raw);
  assert.equal(ctl.view().mode, 'markdown');
  assert.deepEqual(host.listenFile.names(), ['助手']);
  assert.equal(JSON.parse(fs.readFileSync(host.listenFile.path)).chats.oc_old, 'all');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(ctl.file))).sort(), ['behavior', 'routerToolLimit']);
  assert(host.actions.routerToolBudget instanceof RouterToolBudget);
  for (let i = 0; i < 2; i++) assert.equal(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, null);
  assert.match(host.actions.checkRouterTool({ tool: 'read' }, { authority: 'runtime' }).reason, /2 times/);
  fs.writeFileSync(source, 'external edit');
  await assert.rejects(persona(), /router_settings_changed/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'external edit');
});

test('ListenFile keeps the last valid policy and reports a local failure without changing other settings', async t => {
  const { host, ctl, save } = fixture(t);
  const file = host.listenFile.path;
  fs.writeFileSync(file, '{"*":"mention"}');
  assert.equal(ctl.view().effective.listen, 'mention');
  const protectedState = Object.freeze({ untouched: true });
  host.config.governance = protectedState;
  fs.writeFileSync(file, '{');
  assert.equal(ctl.view().sections.behavior, 'error');
  assert.equal(ctl.view().effective.listen, 'mention');
  assert.throws(() => new ListenFile({ file }).current());
  await assert.rejects(save({ action: 'behavior', proactivity: 'proactive' }));
  await save({ action: 'limits', routerToolLimit: 8 });
  assert.equal(host.config.governance, protectedState);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  fs.writeFileSync(file, '{"*":"all"}');
  assert.equal(ctl.view().effective.listen, 'all');
  assert.notEqual(ctl.view().sections.behavior, 'error');
  const restarted = new Governance(host);
  host.actions.routerToolBudget.limit = 3;
  restarted.start();
  assert.equal(restarted.view().routerToolLimit, 8);
  assert.deepEqual(JSON.parse(fs.readFileSync(ctl.file)), { routerToolLimit: 8 });
});

for (const local of [true, false]) {
  test('reload failure never shadows a newer source, local=' + local, async t => {
    const { host, ctl, persona } = fixture(t);
    const { config } = host;
    if (local) {
      config.soulUri = path.join(config.dataDir, 'custom.md');
      fs.writeFileSync(config.soulUri, config.soulText);
    }
    host.reloadSoulWhenIdle = async () => { throw new Error('session failed'); };
    await persona({ mode: 'markdown', soulMarkdown: 'second' });
    await ctl.pending;
    assert.equal(ctl.view().sections.persona, 'error');
    assert.equal(ctl.pending, null);
    if (local) fs.writeFileSync(config.soulUri, 'third');
    else host.document = 'third';
    for (const options of [{ keepLastOnError: true }, {}]) {
      const candidate = { ...config };
      await ctl.load(candidate, host.actions.ovClient, options);
      assert.equal(candidate.soulText, 'third');
    }
    assert.equal((await ctl.handle()).body.sections.persona, 'external');
    host.reloadSoulWhenIdle = () => ctl.load(config);
    await persona({ mode: 'markdown', soulMarkdown: 'third' });
    await ctl.pending;
    assert.equal(ctl.view().sections.persona, 'applied');
    assert.equal(config.soulText, 'third');
  });
}

test('a superseded idle callback cannot clear a newer save', async t => {
  const { host, ctl, persona } = fixture(t);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  host.reloadSoulWhenIdle = () => first.promise;
  await persona({ mode: 'markdown', soulMarkdown: 'old pending' });
  const old = ctl.pending;
  host.reloadSoulWhenIdle = () => second.promise.then(() => ctl.load(host.config));
  await persona({ mode: 'markdown', soulMarkdown: 'latest pending' });
  first.reject(new Error('failed'));
  await old;
  assert.equal(ctl.view().sections.persona, 'pending');
  second.resolve();
  await ctl.pending;
  assert.equal(host.config.soulText, 'latest pending');
  assert.equal(ctl.view().sections.persona, 'applied');
});
