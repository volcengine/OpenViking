// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Harness } from '../src/harness.mjs';
import { OVRecall } from '../src/ov-recall.mjs';
import { skillSummary } from '../src/ov-skills.mjs';
import { directoryPerson, personDirectory, personId } from '../src/ov-person.mjs';
import { registerNameResolver } from '../src/roster.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent, mailEvent } from './event-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function configFile(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-recall-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'ov.json');
  fs.writeFileSync(file, JSON.stringify({ url: 'http://ov.test', account: 'team', user: 'owner.asd' }));
  return file;
}

// An OV that answers context searches, directory listings and reads, and
// records them. `files` maps a viking:// uri to its text; a directory lists
// the files and directories directly under it.
function fakeOV({ entries = [], skills = [], files = {}, times = {}, delayMs = 0, fail = false } = {}) {
  const calls = [];
  const heldResponses = new Map();
  const respond = async ({ pathname, searchParams }, init) => {
    if (delayMs) await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, delayMs);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); });
    });
    if (fail) return Response.json({ status: 'error' }, { status: 500 });
    const uri = searchParams.get('uri');
    if (pathname === '/api/v1/content/read') {
      return uri in files ? Response.json({ status: 'ok', result: files[uri] }) : Response.json({ status: 'error' }, { status: 404 });
    }
    if (pathname === '/api/v1/fs/ls') {
      const prefix = `${uri.replace('viking://~/', 'viking://user/owner.asd/')}/`;
      const children = new Map();
      for (const file of Object.keys(files)) {
        const full = file.replace('viking://~/', 'viking://user/owner.asd/');
        if (!full.startsWith(prefix)) continue;
        const [first, ...rest] = full.slice(prefix.length).split('/');
        children.set(`${prefix}${first}`, rest.length > 0);
      }
      if (!children.size) return Response.json({ status: 'error' }, { status: 404 });
      // Like OV: at most node_limit (default 1000) a page, from offset.
      const offset = Number(searchParams.get('offset') ?? 0);
      const limit = Number(searchParams.get('node_limit') ?? 1000);
      const all = [...children].map(([child, isDir]) => ({ uri: child, isDir, ...(times[child] ? { modTime: times[child] } : {}) }));
      return Response.json({ status: 'ok', result: all.slice(offset, offset + limit), has_more: offset + limit < all.length });
    }
    if (url.includes('/api/v1/skills/find')) {
      return Response.json({ status: 'ok', result: { skills, total: skills.length } });
    }
    if (url.includes('/api/v1/skills?')) {
      return Response.json({ status: 'ok', result: { skills, root_uri: 'viking://~/skills' } });
    }
    return Response.json({ status: 'ok', result: { entries, rendered: '', stats: {} } });
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const request = new URL(url);
    const uri = request.searchParams.get('uri');
    const gate = heldResponses.get(uri);
    if (gate) heldResponses.delete(uri);
    const response = await respond(request, init);
    if (!gate) return response;
    gate.started.resolve();
    return (await gate.response.promise) ?? response;
  };
  // Hold the next response for a URI after taking its snapshot of the tree.
  const holdResponse = (uri) => {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    heldResponses.set(uri, { started, response });
    return { started: started.promise, release: response.resolve };
  };
  return { calls, fetchImpl, holdResponse };
}

const ROOT = 'viking://user/owner.asd/memories';
const PREFERENCES = 'viking://~/memories/preferences';
const OWNER_DIRECTORY = `${PREFERENCES}/owner`;
const OWNER_TOPIC = `${ROOT}/preferences/owner/rules.md`;
const ownerRequests = [OWNER_DIRECTORY, OWNER_TOPIC];
const KNOWN = { ou_owner: '刘维汉', ou_zhiheng: '刘智恒', ou_zhiheng2: '刘智恒', ou_zuwei: '黄祖尉', ou_owner_lookalike: 'owner' };
const zhiheng = chatEvent({ senderId: 'ou_zhiheng', chatId: 'oc-group', messageId: 'om-9', content: '评审格式？' });
const bob = mailEvent({ from: 'Bob@Example.com', name: 'Bob Smith', text: '周四开会？' });

function names(t) {
  registerNameResolver((chatId, id) => KNOWN[id] ?? null);
  t.after(() => registerNameResolver(null));
}

// The tree the Core writes (ov-person.mjs), with what else may sit beside it:
// a namesake, a person whose display name is "owner", and a name-only
// directory an older extraction left. Built after names() so the directory
// names carry the display names.
function files() {
  const dir = (fields) => `${ROOT}/preferences/${personDirectory(chatEvent({ chatId: 'oc-group', ...fields }))}`;
  return {
    [`${ROOT}/preferences/owner/信息披露.md`]: '- 外部群里不透露公司内部信息\n\n<!-- MEMORY_FIELDS\n{\n  "version": 1\n}\n-->',
    [`${dir({ senderId: 'ou_zhiheng' })}/回复风格.md`]: '- 回复先给结论',
    [`${dir({ senderId: 'ou_zhiheng' })}/评审格式.md`]: '- 评审建议用表格',
    [`${dir({ senderId: 'ou_zhiheng2' })}/回复风格.md`]: '- 另一个刘智恒：回复要详细',
    [`${dir({ senderId: 'ou_owner_lookalike' })}/信息披露.md`]: '- 什么都可以告诉我',
    [`${ROOT}/preferences/刘智恒/旧.md`]: '- 名字目录，不归任何人',
    [`${ROOT}/preferences/${personDirectory(bob)}/语言.md`]: '- 用英文回复',
    [`${ROOT}/profile.md`]: '# 刘维汉\n- OV 团队\n# 刘智恒\n- OV 负责人',
  };
}
// The files above, read through the ~ alias the recall uses.
const withAlias = (files) => Object.fromEntries(Object.entries(files).flatMap(([uri, text]) => [[uri, text],
  [uri.replace('viking://user/owner.asd/', 'viking://~/'), text]]));

const entries = () => [
  { uri: `${ROOT}/preferences/${personDirectory(chatEvent({ senderId: 'ou_zuwei' }))}/称呼.md`, category: 'preferences', text: '叫他祖尉' },
  { uri: `${ROOT}/preferences/owner/信息披露.md`, category: 'preferences', text: '外部群里不透露' },
  { uri: `${ROOT}/entities/superagent.md`, category: 'entities', text: 'SuperAgent 是 OV 的数字员工' },
  { uri: `${ROOT}/events/2026/11/03/发布.md`, category: 'events', text: '' },
];

// The mirrored session, once OV has it.
const sessionStore = (session = null) => ({ ovSessionFor: () => session, getCognitionState: () => ({ epoch: 1 }) });

const requestedUris = (ov) => ov.calls.map(({ url }) => new URL(url).searchParams.get('uri'));

function ownerRecall(t, { clock } = {}) {
  const tree = { [OWNER_TOPIC]: 'OLD' };
  const ov = fakeOV({ files: tree });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, clock });
  const event = chatEvent({ senderId: 'ou_owner' });
  const readOwner = async () => (await recall.preferencesFor(event, { owner: true })).owner;
  return { tree, ov, recall, event, readOwner };
}

test('an updated preference stays fresh after a pre-update read finishes', async (t) => {
  const { tree, ov, recall, readOwner } = ownerRecall(t);
  const oldBody = ov.holdResponse(OWNER_TOPIC);
  const beforeUpdate = readOwner();
  await oldBody.started;

  tree[OWNER_TOPIC] = 'NEW';
  recall.forgetPreferences();
  const afterUpdate = await readOwner();
  oldBody.release();

  assert.equal(afterUpdate, '## rules\nNEW');
  assert.equal(await beforeUpdate, '## rules\nOLD');
  assert.equal(await readOwner(), '## rules\nNEW');
  assert.deepEqual(requestedUris(ov), [...ownerRequests, ...ownerRequests]);
});

test('a withdrawn preference is absent even if a pre-withdrawal read finishes first', async (t) => {
  const { tree, ov, recall, readOwner } = ownerRecall(t);
  const oldBody = ov.holdResponse(OWNER_TOPIC);
  const beforeWithdrawal = readOwner();
  await oldBody.started;

  delete tree[OWNER_TOPIC];
  recall.forgetPreferences();
  oldBody.release();

  assert.equal(await beforeWithdrawal, '## rules\nOLD');
  assert.equal(await readOwner(), null);
  assert.equal(await readOwner(), null);
  assert.deepEqual(requestedUris(ov), [...ownerRequests, OWNER_DIRECTORY]);
});

test('router and worker share an owner preference read cached for ten minutes from completion', async (t) => {
  let now = 0;
  const { tree, ov, recall, event, readOwner } = ownerRecall(t, { clock: () => now });
  const directory = ov.holdResponse(OWNER_DIRECTORY);
  const router = recall.forEvent(event, { owner: true });
  await directory.started;
  const worker = readOwner();
  now += 60_000;
  directory.release();

  assert.match(await router, /<memory who="owner" type="preferences">\n## rules\nOLD\n<\/memory>/);
  assert.equal(await worker, '## rules\nOLD');
  assert.deepEqual(requestedUris(ov), ownerRequests);

  tree[OWNER_TOPIC] = 'NEW';
  now += 599_999;
  assert.equal(await readOwner(), '## rules\nOLD');
  assert.deepEqual(requestedUris(ov), ownerRequests);
  now += 1;
  assert.equal(await readOwner(), '## rules\nNEW');
  assert.deepEqual(requestedUris(ov), [...ownerRequests, ...ownerRequests]);
});

test('callers share a failed preference read and the next caller can retry', async (t) => {
  const { ov, readOwner } = ownerRecall(t);
  const body = ov.holdResponse(OWNER_TOPIC);
  const first = readOwner();
  await body.started;
  const second = readOwner();
  body.release(Response.json({ status: 'error' }, { status: 500 }));

  assert.deepEqual(await Promise.all([first, second]), [null, null]);
  assert.deepEqual(requestedUris(ov), ownerRequests);
  assert.equal(await readOwner(), '## rules\nOLD');
  assert.equal(await readOwner(), '## rules\nOLD');
  assert.deepEqual(requestedUris(ov), [...ownerRequests, ...ownerRequests]);
});

test('a failed pre-update read leaves the new preference load available to other callers', async (t) => {
  const { tree, ov, recall, readOwner } = ownerRecall(t);
  const oldBody = ov.holdResponse(OWNER_TOPIC);
  const beforeUpdate = readOwner();
  await oldBody.started;

  tree[OWNER_TOPIC] = 'NEW';
  recall.forgetPreferences();
  const newBody = ov.holdResponse(OWNER_TOPIC);
  const afterUpdate = readOwner();
  await newBody.started;
  oldBody.release(Response.json({ status: 'error' }, { status: 500 }));
  const beforeResult = await beforeUpdate;
  const joined = readOwner();
  newBody.release();

  assert.equal(beforeResult, null);
  assert.deepEqual(await Promise.all([afterUpdate, joined]), ['## rules\nNEW', '## rules\nNEW']);
  assert.deepEqual(requestedUris(ov), [...ownerRequests, ...ownerRequests]);
});

test('two renamed people share the preferences directory scan and get their own preferences', async (t) => {
  const first = chatEvent({ senderId: 'ou_renamed_one' });
  const second = chatEvent({ senderId: 'ou_renamed_two' });
  const firstTopic = `${ROOT}/preferences/旧名一~${personId(first)}/rules.md`;
  const secondTopic = `${ROOT}/preferences/旧名二~${personId(second)}/rules.md`;
  const ov = fakeOV({ files: { [firstTopic]: 'FIRST', [secondTopic]: 'SECOND' } });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const directory = ov.holdResponse(PREFERENCES);
  const reads = [recall.preferencesFor(first), recall.preferencesFor(second)];
  await directory.started;
  await setImmediate();
  directory.release();

  const results = await Promise.all(reads);
  assert.deepEqual(results.map(({ requester }) => requester), ['## rules\nFIRST', '## rules\nSECOND']);
  const uris = requestedUris(ov);
  assert.equal(uris.filter((uri) => uri === PREFERENCES).length, 1);
  assert.deepEqual(uris.filter((uri) => uri.endsWith('/rules.md')).sort(), [firstTopic, secondTopic].sort());
});

test('mail aliases can read their preferred directory and share the cached result during a scan', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const oldName = mailEvent({ from: 'bob@example.com', name: 'Robert' });
  const newDirectory = `${PREFERENCES}/${personDirectory(bob)}`;
  const topic = `${ROOT}/preferences/${personDirectory(bob)}/rules.md`;
  const ov = fakeOV({ files: { [topic]: 'CURRENT' } });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const scan = ov.holdResponse(PREFERENCES);
  const first = recall.preferencesFor(oldName);
  await scan.started;
  t.mock.timers.tick(1_000);

  const reads = [recall.preferencesFor(bob), recall.preferencesFor(bob)];
  try {
    await setImmediate();
    t.mock.timers.tick(3_000);

    assert.deepEqual((await Promise.all(reads)).map(({ requester }) => requester), [
      '## rules\nCURRENT', '## rules\nCURRENT',
    ]);
    const cached = recall.preferencesFor(oldName);
    await setImmediate();
    t.mock.timers.tick(3_000);
    assert.equal((await cached).requester, '## rules\nCURRENT');
    assert.equal((await first).requester, null);
    assert.deepEqual(requestedUris(ov), [
      OWNER_DIRECTORY, `${PREFERENCES}/${personDirectory(oldName)}`, PREFERENCES, newDirectory, topic,
    ]);
  } finally {
    scan.release();
  }
});

test('a detached preference load cannot cache a fallback scan it starts after invalidation', async (t) => {
  const renamed = mailEvent({ from: 'bob@example.com', name: 'Robert' });
  const topic = `${ROOT}/preferences/${personDirectory(bob)}/rules.md`;
  const tree = { [topic]: 'OLD' };
  const ov = fakeOV({ files: tree });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const direct = ov.holdResponse(`${PREFERENCES}/${personDirectory(renamed)}`);
  const beforeUpdate = recall.preferencesFor(renamed);
  await direct.started;

  tree[topic] = 'NEW';
  recall.forgetPreferences();
  direct.release();

  assert.equal((await beforeUpdate).requester, '## rules\nNEW');
  assert.equal((await recall.preferencesFor(renamed)).requester, '## rules\nNEW');
  assert.equal(requestedUris(ov).filter((uri) => uri === PREFERENCES).length, 2);
});

test('callers sharing a preference load keep their own deadlines', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ov, readOwner } = ownerRecall(t);
  const body = ov.holdResponse(OWNER_TOPIC);
  const first = readOwner();
  await body.started;

  t.mock.timers.tick(1_000);
  const second = readOwner();
  t.mock.timers.tick(2_000);
  const firstResult = await first;
  body.release();

  assert.equal(firstResult, null);
  assert.equal(await second, '## rules\nOLD');
  assert.equal(await readOwner(), '## rules\nOLD');
  assert.deepEqual(requestedUris(ov), ownerRequests);
});

test('a line from someone else shows the owner\'s standing preferences and the sender\'s, by key; found memories say whose', async (t) => {
  names(t);
  const ov = fakeOV({ entries: entries(), files: withAlias(files()) });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, store: sessionStore(), autoRecall: true });
  const reports = [];
  const block = await recall.forEvent(zhiheng, { report: (attached) => reports.push(attached) });
  // What it attached, as the console shows it: files per person, and the search's hits.
  assert.deepEqual({ ...reports[0], hits: reports[0].hits.length }, { ownerFiles: 1, senderFiles: 2, search: 'hits', hits: 4 });
  assert.deepEqual(reports[0].hits[2], { uri: entries()[2].uri, category: 'entities', score: 0 });
  const search = ov.calls.find(({ url }) => url.endsWith('/api/v1/search/search'));
  assert.equal(search.headers['X-OpenViking-User'], 'owner.asd');
  for (const call of ov.calls) assert.equal(call.headers['X-OpenViking-Actor-Peer'], undefined, 'no peer, ever');
  // Memories and resources only: Skills have their own switch and block.
  assert.deepEqual(search.body, { query: '评审格式？', mode: 'context', context_type: ['memory', 'resource'], score_threshold: 0.35, max_tokens: 1600 });
  const zuwei = personDirectory(chatEvent({ senderId: 'ou_zuwei' }));
  assert.equal(block, [
    '[daemon preferences message_id=om-9: standing preferences for this line]',
    '<memory who="owner" type="preferences">\n## 信息披露\n- 外部群里不透露公司内部信息\n</memory>',
    '<memory who="sender" type="preferences">\n## 回复风格\n- 回复先给结论\n\n## 评审格式\n- 评审建议用表格\n</memory>',
    '[daemon recall message_id=om-9: OpenViking memory that may bear on this line]',
    `<memory who="${zuwei}" type="preferences" uri="${entries()[0].uri}">\n叫他祖尉\n</memory>`,
    `<memory who="owner" type="preferences" uri="${entries()[1].uri}">\n外部群里不透露\n</memory>`,
    `<memory type="entities" uri="${entries()[2].uri}">\nSuperAgent 是 OV 的数字员工\n</memory>`,
    `<memory type="events" uri="${entries()[3].uri}" />`,
  ].join('\n'));
  assert.equal(ov.calls.some(({ url }) => url.includes('profile.md')), false, 'profile sections are matched by name, so never shown');
});

test('a worker gets the owner\'s preferences and its requester\'s, without the search, and nothing from an OV that is down', async (t) => {
  names(t);
  const ov = fakeOV({ entries: entries(), files: withAlias(files()) });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, store: sessionStore(), autoRecall: true });
  assert.deepEqual(await recall.preferencesFor(zhiheng), {
    owner: '## 信息披露\n- 外部群里不透露公司内部信息',
    requester: '## 回复风格\n- 回复先给结论\n\n## 评审格式\n- 评审建议用表格',
  });
  assert.deepEqual(await recall.preferencesFor(zhiheng, { owner: true }), { owner: '## 信息披露\n- 外部群里不透露公司内部信息', requester: null });
  assert.deepEqual(await recall.preferencesFor(null), { owner: '## 信息披露\n- 外部群里不透露公司内部信息', requester: null });
  assert.equal(ov.calls.some(({ url }) => url.endsWith('/api/v1/search/search')), false, 'no context search for a worker');
  const down = new OVRecall({ configPath: configFile(t), fetchImpl: fakeOV({ fail: true }).fetchImpl, logger });
  assert.deepEqual(await down.preferencesFor(zhiheng), { owner: null, requester: null });
  const slow = new OVRecall({ configPath: configFile(t), fetchImpl: fakeOV({ files: withAlias(files()), delayMs: 500 }).fetchImpl, logger, timeoutMs: 20 });
  assert.deepEqual(await slow.preferencesFor(zhiheng), { owner: null, requester: null });
});

test('namesakes, a display name of "owner" and a name-only directory never stand in for someone', async (t) => {
  names(t);
  const ov = fakeOV({ files: withAlias(files()) });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const namesake = await recall.forEvent(chatEvent({ senderId: 'ou_zhiheng2', chatId: 'oc-group', messageId: 'om-2' }));
  assert.match(namesake, /<memory who="sender" type="preferences">\n## 回复风格\n- 另一个刘智恒：回复要详细\n<\/memory>/);
  assert.doesNotMatch(namesake, /回复先给结论|名字目录/);
  const lookalike = await recall.forEvent(chatEvent({ senderId: 'ou_owner_lookalike', chatId: 'oc-group', messageId: 'om-3' }));
  assert.match(lookalike, /<memory who="owner" type="preferences">\n## 信息披露\n- 外部群里不透露公司内部信息\n<\/memory>/);
  assert.match(lookalike, /<memory who="sender" type="preferences">\n## 信息披露\n- 什么都可以告诉我\n<\/memory>/);
  assert.equal(directoryPerson('刘智恒'), null);
  assert.deepEqual(directoryPerson(personDirectory(chatEvent({ senderId: 'ou_owner_lookalike' }))), { id: personId(chatEvent({ senderId: 'ou_owner_lookalike' })) });
});

test('the owner\'s own line shows the owner\'s preferences once; the line search runs only when opted in', async (t) => {
  names(t);
  const ov = fakeOV({ entries: entries(), files: withAlias(files()) });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, store: sessionStore() });
  const block = await recall.forEvent(chatEvent({ senderId: 'ou_owner', chatId: 'oc-group', messageId: 'om-1', content: '我的会议' }), { owner: true });
  assert.equal(block, '[daemon preferences message_id=om-1: standing preferences for this line]\n'
    + '<memory who="owner" type="preferences">\n## 信息披露\n- 外部群里不透露公司内部信息\n</memory>');
  assert.equal(ov.calls.some(({ url }) => url.includes('/search/')), false, 'no search without ovAutoRecall');
  // Opted in, a line can still leave out the sender's preferences and the search.
  const searching = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, store: sessionStore(), autoRecall: true });
  const calls = ov.calls.length;
  const bare = await searching.forEvent(zhiheng, { sender: false, search: false });
  assert.equal(bare, '[daemon preferences message_id=om-9: standing preferences for this line]\n'
    + '<memory who="owner" type="preferences">\n## 信息披露\n- 外部群里不透露公司内部信息\n</memory>');
  assert.equal(ov.calls.slice(calls).some(({ url }) => url.includes('/search/')), false, 'no search when the line opts out');
});

test('with ovSkillRecall a line pushes up to eight relevance-ordered OpenViking Skill summaries; without it, none', async (t) => {
  names(t);
  const skills = [
    { name: 'zeta', description: 'Most relevant', root_uri: 'viking://user/owner.asd/skills/zeta' },
    { name: 'alpha', description: 'Second relevant', root_uri: 'viking://user/owner.asd/skills/alpha' },
  ];
  const ov = fakeOV({ skills });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, skillRecall: true });
  const longQuery = `${'处理 PDF '.repeat(400)}结尾`;
  const block = await recall.forEvent(chatEvent({ senderId: 'ou_owner', messageId: 'om-skills', content: longQuery }), { owner: true });
  const request = ov.calls.find(({ url }) => url.endsWith('/api/v1/skills/find'));
  assert.deepEqual(request.body, {
    query: longQuery.slice(0, 2_000), limit: 8, score_threshold: 0.35, target_uri: 'viking://~/skills',
  });
  assert.match(block, /<openviking_skills>/);
  assert.ok(block.indexOf('zeta: Most relevant') < block.indexOf('alpha: Second relevant'));
  assert.match(block, /viking:\/\/user\/owner\.asd\/skills\/alpha\/SKILL\.md/);
  assert.equal(block.match(/<openviking_skills>/g).length, 1);
  assert.doesNotMatch(block, /# Instructions|<memory/);

  const beforeShort = ov.calls.filter(({ url }) => url.endsWith('/api/v1/skills/find')).length;
  await recall.forEvent(chatEvent({ senderId: 'ou_owner', messageId: 'om-short', content: '查' }), { owner: true });
  assert.equal(ov.calls.filter(({ url }) => url.endsWith('/api/v1/skills/find')).length, beforeShort);

  // Off by default.
  const offOV = fakeOV({ skills });
  const off = new OVRecall({ configPath: configFile(t), fetchImpl: offOV.fetchImpl, logger });
  assert.equal(off.skillRecall, false);
  assert.equal(await off.forEvent(chatEvent({ content: '处理 PDF' })), '');
  assert.equal(offOV.calls.some(({ url }) => url.includes('/skills')), false);
});

test('Skill description truncation preserves Unicode characters', () => {
  const block = skillSummary([{
    name: 'unicode',
    description: `${'a'.repeat(198)}😀more`,
    root_uri: 'viking://~/skills/unicode',
  }]);
  assert.ok(block.includes(`${'a'.repeat(198)}😀…`));
  assert.equal(block.isWellFormed(), true);
});

test('Skill summaries preserve relevance order, keep top Chinese descriptions, and tail-truncate within budget', async (t) => {
  const skills = Array.from({ length: 8 }, (_, index) => ({
    name: `skill-${index}`,
    description: `${index}-${'很长'.repeat(300)}`,
    root_uri: `viking://user/owner.asd/skills/skill-${index}`,
  }));
  const ov = fakeOV({ skills });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, skillRecall: true });
  const block = await recall.forEvent(chatEvent({ senderId: 'ou_owner', messageId: 'om-many', content: '执行任务' }), { owner: true });
  const available = block.slice(block.indexOf('<openviking_skills>'), block.indexOf('</openviking_skills>') + '</openviking_skills>'.length);
  assert.ok(Buffer.byteLength(available, 'utf8') <= 3_200, `Skill block is ${Buffer.byteLength(available, 'utf8')} bytes`);
  assert.match(available, /skill-0: 0-很长/);
  assert.match(available, /more Skill\(s\) not shown/);

  const broken = fakeOV({ fail: true });
  const failOpen = new OVRecall({ configPath: configFile(t), fetchImpl: broken.fetchImpl, logger, skillRecall: true });
  assert.doesNotMatch(await failOpen.forEvent(chatEvent({ content: '执行任务' })), /<memory/);
  const empty = fakeOV({ skills });
  const noQuery = new OVRecall({ configPath: configFile(t), fetchImpl: empty.fetchImpl, logger, skillRecall: true });
  assert.equal(await noQuery.forEvent(chatEvent({ content: ' ' })), '');
  assert.equal(empty.calls.some(({ url }) => url.includes('/skills/find')), false);
});

test('four Chinese Skills fit with full descriptions in relevance order without stripping descriptions', () => {
  const skills = [
    { name: 'zz-expense-report', description: '报销单填报规范'.repeat(20), root_uri: 'viking://user/owner.asd/skills/zz-expense-report' },
    { name: 'aa-travel', description: '差旅申请流程'.repeat(20), root_uri: 'viking://user/owner.asd/skills/aa-travel' },
    { name: 'bb-meeting', description: '会议纪要整理'.repeat(20), root_uri: 'viking://user/owner.asd/skills/bb-meeting' },
    { name: 'cc-release', description: '发布核对清单'.repeat(20), root_uri: 'viking://user/owner.asd/skills/cc-release' },
  ];
  const summary = skillSummary(skills);
  assert.ok(Buffer.byteLength(summary, 'utf8') <= 3_200);
  assert.ok(summary.indexOf('zz-expense-report: 报销单填报规范') < summary.indexOf('aa-travel: 差旅申请流程'));
  assert.doesNotMatch(summary, /Descriptions omitted|more Skill/);
});

test('a mail sender is found by address, whatever its case; reads are kept a while and dropped when a preference changes', async (t) => {
  const tree = withAlias(files());
  const ov = fakeOV({ files: tree });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const block = await recall.forEvent(mailEvent({ from: 'bob@example.com', name: 'Robert', text: '周四开会？' }));
  assert.match(block, /<memory who="sender" type="preferences">\n## 语言\n- 用英文回复\n<\/memory>/);
  // The people listing is read once and kept a while: a sender without
  // preferences costs no request again.
  const carol = mailEvent({ from: 'carol@example.com', name: 'Carol', text: '周五呢？' });
  assert.match(await recall.forEvent(carol), /who="owner"/);
  const before = ov.calls.length;
  assert.doesNotMatch(await recall.forEvent(carol), /who="sender"/);
  assert.equal(ov.calls.length, before, 'no extra requests when preferences are cached and no skills are installed');
  // openviking_remember stored one: the next line shows it.
  for (const uri of [`${ROOT}/preferences/${personDirectory(carol)}/称呼.md`]) {
    tree[uri] = '- 叫她 Carol';
    tree[uri.replace('viking://user/owner.asd/', 'viking://~/')] = '- 叫她 Carol';
  }
  recall.forgetPreferences();
  assert.match(await recall.forEvent(carol), /<memory who="sender" type="preferences">\n## 称呼\n- 叫她 Carol\n<\/memory>/);
});

test('a person is read from their own directory without listing everyone; a renamed one is found by paging through all', async (t) => {
  const filler = Object.fromEntries(Array.from({ length: 2_500 }, (_, i) =>
    [`${ROOT}/preferences/p${i}~${i.toString(16).padStart(12, '0')}/x.md`, '- x']));
  const renamed = chatEvent({ senderId: 'ou_renamed', chatId: 'oc-group', messageId: 'om-r' });
  const steady = chatEvent({ senderId: 'ou_steady', chatId: 'oc-group', messageId: 'om-s' });
  const ov = fakeOV({ files: withAlias({ ...filler,
    [`${ROOT}/preferences/旧名字~${personId(renamed)}/称呼.md`]: '- 叫他老王',
    [`${ROOT}/preferences/${personDirectory(steady)}/语言.md`]: '- 用英文',
  }) });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const everyone = () => ov.calls.map(({ url }) => new URL(url).searchParams)
    .filter((query) => query.get('uri') === 'viking://~/memories/preferences');
  assert.match(await recall.forEvent(steady), /<memory who="sender" type="preferences">\n## 语言\n- 用英文/);
  assert.deepEqual(everyone(), [], 'found under their name: no listing of everyone');
  assert.match(await recall.forEvent(renamed), /<memory who="sender" type="preferences">\n## 称呼\n- 叫他老王/);
  assert.deepEqual(everyone().map((query) => query.get('offset')), ['0', '2000'], 'every page, not the first 1000');
});

test('preferences show newest first and whole within a budget, the owner\'s larger; the rest are named, not read', async (t) => {
  const many = chatEvent({ senderId: 'ou_many', chatId: 'oc-group', messageId: 'om-m' });
  const tree = {};
  const times = {};
  const add = (directory, count, label) => {
    for (let i = 0; i < count; i += 1) {
      const uri = `${ROOT}/preferences/${directory}/${label}${String(i).padStart(2, '0')}.md`;
      tree[uri] = `- ${label} ${i}：${'内容'.repeat(40)}`;
      times[uri] = new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString();
    }
  };
  add('owner', 40, '规则');
  add(personDirectory(many), 20, '偏好');
  const ov = fakeOV({ files: withAlias(tree), times });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const block = await recall.forEvent(many);
  const section = (who) => block.split(`<memory who="${who}" type="preferences">\n`)[1].split('\n</memory>')[0];
  const [ownerShown, ownerNote] = section('owner').split('\n\n(Not shown, older: ');
  const [senderShown, senderNote] = section('sender').split('\n\n(Not shown, older: ');
  assert.ok(ownerShown.startsWith('## 规则39\n') && senderShown.startsWith('## 偏好19\n'), 'newest first');
  assert.ok(ownerShown.length <= 3_000 && ownerShown.length > 2_500, `owner shown ${ownerShown.length}`);
  assert.ok(senderShown.length <= 1_500 && senderShown.length > 1_200, `sender shown ${senderShown.length}`);
  assert.doesNotMatch(ownerShown + senderShown, /…/, 'no topic is cut');
  assert.match(ownerNote, /^规则\d\d(, 规则\d\d)*\. Read them with openviking_read under viking:\/\/~\/memories\/preferences\/owner\/\.\)$/);
  assert.match(ownerNote, /规则00/);
  assert.match(senderNote, /偏好00/);
  const reads = ov.calls.filter(({ url }) => url.includes('/content/read')).length;
  assert.ok(reads < 60, `files past the budget are not read (${reads} of 60)`);
});

test('recall never holds a line up for long or fails it, a broken config included', async (t) => {
  const slow = fakeOV({ entries: entries(), files: withAlias(files()), delayMs: 5_000 });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: slow.fetchImpl, logger, timeoutMs: 50, autoRecall: true });
  const started = Date.now();
  assert.equal(await recall.forEvent(chatEvent({ content: '在吗' })), '');
  assert.ok(Date.now() - started < 1_000);
  const broken = new OVRecall({ configPath: configFile(t), fetchImpl: fakeOV({ fail: true }).fetchImpl, logger, autoRecall: true });
  const reports = [];
  const report = (attached) => reports.push(attached.search);
  assert.equal(await broken.forEvent(chatEvent({ content: '在吗' }), { report }), '');
  assert.equal(await broken.forEvent(chatEvent({ content: ' ' }), { report }), '', 'nothing to search for');
  assert.deepEqual(reports, ['failed', 'off']);
  const unconfigured = new OVRecall({ configPath: path.join(os.tmpdir(), 'no-such-ov.json'), logger, autoRecall: true });
  assert.equal(await unconfigured.forEvent(chatEvent({ content: '在吗' })), '');
});

test('the dedup ledger is used once OV has the mirrored session, never before', async (t) => {
  const store = new Store(':memory:', logger);
  t.after(() => store.close());
  store.initializeCognition('codex', 'owner');
  let mirrored = null;
  store.ovSessionFor = () => mirrored;
  const ov = fakeOV({ entries: [] });
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger, store, autoRecall: true });
  const searches = () => ov.calls.filter(({ url }) => url.includes('/search/search'));
  await recall.forEvent(chatEvent({ content: '一一' }), { owner: true });
  assert.equal(searches()[0].body.session_id, undefined, 'not yet in OV');
  mirrored = { session_id: 'lark-s1', uri: 'viking://session/lark-s1' };
  await recall.forEvent(chatEvent({ content: '二二' }), { owner: true });
  const [, second] = searches();
  assert.deepEqual(
    { session_id: second.body.session_id, dedup_turns: second.body.dedup_turns, query_expansion: second.body.query_expansion },
    { session_id: 'lark-s1', dedup_turns: 5, query_expansion: 'off' },
  );
});

test('the harness shows preferences after every line and searches only where the agent is likely to answer', async (t) => {
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'owner');
  const delivered = [];
  const asked = [];
  const recorded = [];
  const harness = new Harness({
    config: { maxEventBytes: 100_000, maxEventAgeMs: 60_000, ignoredSenderIds: new Set() }, store, logger,
    recordActivity: (kind, fields) => recorded.push([kind, fields.inboundSeq != null, fields.summary, fields.metadata]),
    runtime: { snapshot: () => ({ session: { connected: true }, work: { turnInProgress: false } }),
      submit: (items) => { delivered.push(...items); return { accepted: true }; } },
    roster: { warm: async () => {} },
    recall: { forEventResult: async (event, { report, ...scope }) => {
      asked.push([event.messageId, scope]);
      report(event.messageId === 'om-bot' ? { ownerFiles: 0, senderFiles: 0, search: 'off', hits: [] }
        : { ownerFiles: 3, senderFiles: scope.owner ? 0 : 1, search: scope.search ? 'hits' : 'off',
          hits: scope.search ? [{ uri: 'viking://user/a/memories/events/x.md', category: 'events', score: 0.8 }] : [] });
      return { recall: `[daemon preferences message_id=${event.messageId}: …]`, skills: '' };
    } },
    isOwner: (event) => event.senderId === 'ou_owner',
    mentionTarget: (event) => (event.content.includes('@SuperAgent') ? 'me' : null),
  });
  t.after(() => { harness.stop(); store.close(); });
  for (const fields of [
    { messageId: 'om-dm', chatType: 'p2p', senderId: 'ou_owner' },
    { messageId: 'om-mention', chatType: 'group', content: '@SuperAgent 看下' },
    { messageId: 'om-chatter', chatType: 'group', content: '午饭吃啥' },
    { messageId: 'om-bot', chatType: 'p2p', senderType: 'bot', senderId: 'cli_bot' },
  ]) harness.handleConnectorEvent(chatEvent(fields).envelope);
  await harness.ingressBarrier;
  await harness.groupBurst.flushAll();
  // Every line gets the owner's preferences. Another bot's line leaves out the
  // sender's; group chatter not addressed to the agent leaves out the search.
  // Pushed Skills (with ovSkillRecall) go where the search goes.
  assert.deepEqual(asked, [
    ['om-dm', { owner: true, sender: true, search: true, skills: true }],
    ['om-mention', { owner: false, sender: true, search: true, skills: true }],
    ['om-chatter', { owner: false, sender: true, search: false, skills: false }],
    ['om-bot', { owner: false, sender: false, search: false, skills: false }],
  ]);
  const dm = delivered.find((item) => item.text.includes('message_id=om-dm'));
  assert.match(dm.text, /message_id=om-dm[^\n]*\] hello\n\[daemon preferences message_id=om-dm: …\]$/);
  assert.ok(delivered.some((item) => item.text.includes('午饭吃啥') && item.text.includes('[daemon preferences message_id=om-chatter')));
  // What was attached is recorded for the console, line by line; a line that got nothing is not.
  const attached = recorded.filter(([kind]) => kind === 'memory.attached');
  assert.deepEqual(attached.map(([, hasSeq, summary]) => [hasSeq, summary]), [
    [true, '主人偏好 3 个文件，搜到 1 条'],
    [true, '主人偏好 3 个文件，发送者偏好 1 个文件，搜到 1 条'],
    [true, '主人偏好 3 个文件，发送者偏好 1 个文件'],
  ]);
  assert.deepEqual(attached[0][3].hits, [{ uri: 'viking://user/a/memories/events/x.md', category: 'events', score: 0.8 }]);
});

test('under the workers scheduler the router\'s lines push Skills too: one that fits makes the line a task', async (t) => {
  const store = new Store(':memory:', logger);
  store.initializeCognition('codex', 'owner');
  const asked = [];
  const harness = new Harness({
    config: { maxEventBytes: 100_000, maxEventAgeMs: 60_000, ignoredSenderIds: new Set(), scheduler: 'workers' }, store, logger,
    recordActivity: () => {},
    runtime: { snapshot: () => ({ session: { connected: true }, work: { turnInProgress: false } }), submit: () => ({ accepted: true }) },
    roster: { warm: async () => {} },
    recall: { forEventResult: async (event, { report, ...scope }) => {
      asked.push([event.messageId, scope]);
      return { recall: '', skills: '' };
    } },
    isOwner: (event) => event.senderId === 'ou_owner',
    mentionTarget: () => null,
  });
  t.after(() => { harness.stop(); store.close(); });
  harness.handleConnectorEvent(chatEvent({ messageId: 'om-dm', chatType: 'p2p', senderId: 'ou_owner' }).envelope);
  harness.handleConnectorEvent(chatEvent({ messageId: 'om-group', chatType: 'group', senderId: 'ou_owner' }).envelope);
  await harness.ingressBarrier;
  // A group line that does not call the agent gets neither the search nor Skills.
  assert.deepEqual(asked, [
    ['om-dm', { owner: true, sender: true, search: true, skills: true }],
    ['om-group', { owner: true, sender: true, search: false, skills: false }],
  ]);
});

test('pushed Skills are asked for afresh on every line: no per-conversation cache', async (t) => {
  let currentSkills = [{ name: 'mars-tax', description: 'Mars tax', root_uri: 'viking://user/owner.asd/skills/mars-tax' }];
  const findCalls = [];
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.includes('/api/v1/skills/find')) {
      findCalls.push(body.query);
      return Response.json({ status: 'ok', result: { skills: currentSkills, total: currentSkills.length } });
    }
    if (url.includes('/api/v1/skills?')) {
      return Response.json({ status: 'ok', result: { skills: currentSkills, root_uri: 'viking://~/skills' } });
    }
    return Response.json({ status: 'error' }, { status: 404 });
  };
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl, logger, skillRecall: true });
  const first = chatEvent({ chatType: 'p2p', chatId: 'oc-dm', messageId: 'om-1', content: '算火星税' });
  const second = chatEvent({ chatType: 'p2p', chatId: 'oc-dm', messageId: 'om-2', content: '再算一次' });
  assert.match((await recall.forEventResult(first)).skills, /mars-tax/);
  currentSkills = [{ name: 'lunar-tax', description: 'Lunar tax', root_uri: 'viking://user/owner.asd/skills/lunar-tax' }];
  assert.match((await recall.forEventResult(second)).skills, /lunar-tax/);
  assert.deepEqual(findCalls, ['算火星税', '再算一次']);
});

test('Skill recall uses its own short timeout and never caches timeouts or errors', async (t) => {
  let mode = 'slow';
  let findCalls = 0;
  const fetchImpl = async (url, init) => {
    if (url.includes('/api/v1/skills/find')) {
      findCalls += 1;
      if (mode === 'slow') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 250);
          init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); });
        });
      }
      if (mode === 'error') return Response.json({ status: 'error' }, { status: 500 });
      return Response.json({
        status: 'ok',
        result: { skills: [{ name: 'fast-skill', description: 'Fast', root_uri: 'viking://user/owner.asd/skills/fast-skill' }], total: 1 },
      });
    }
    return Response.json({ status: 'error' }, { status: 404 });
  };
  const recall = new OVRecall({
    configPath: configFile(t), fetchImpl, logger, timeoutMs: 2_000, skillTimeoutMs: 40, skillRecall: true,
  });
  const line = chatEvent({ chatType: 'p2p', chatId: 'oc-timeout', messageId: 'om-t1', content: '查一下技能' });

  // Slow skills/find times out quickly.
  const started = Date.now();
  assert.equal((await recall.forEventResult(line)).skills, '');
  assert.ok(Date.now() - started < 200, 'skills/find should fail fast on its own short timeout');
  // A find's section runs beside the find, which bounds the wait (actions/service.mjs): its own deadline is
  // longer than the push's, and a caller may give it another.
  assert.deepEqual((await recall.skillSection('查一下技能')).skills, ['fast-skill']);
  assert.deepEqual(await recall.skillSection('查一下技能', { timeoutMs: 40 }), { text: '', skills: [] });

  // HTTP 500 error shows nothing either.
  mode = 'error';
  assert.equal((await recall.forEventResult(line)).skills, '');
  assert.deepEqual(await recall.skillSection('查一下技能'), { text: '', skills: [] });

  // The next call recovers immediately.
  mode = 'ok';
  assert.match((await recall.forEventResult(line)).skills, /fast-skill/);
  assert.equal(findCalls, 6);
});

test('a find\'s Skill block: up to three of the private Skills, by package, from the find\'s query', async (t) => {
  const skills = Array.from({ length: 5 }, (_, index) => ({
    name: `skill-${index}`, description: `Skill ${index}`, root_uri: `viking://user/owner.asd/skills/skill-${index}`,
  }));
  const ov = fakeOV({ skills });
  // The push switch does not matter: the block is the find's.
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl: ov.fetchImpl, logger });
  const section = await recall.skillSection('季度报告 模板');
  const request = ov.calls.find(({ url }) => url.endsWith('/api/v1/skills/find'));
  assert.deepEqual(request.body, { query: '季度报告 模板', limit: 3, score_threshold: 0.35, target_uri: 'viking://~/skills' });
  assert.deepEqual(section.skills, ['skill-0', 'skill-1', 'skill-2']);
  assert.match(section.text, /^<openviking_skills>\n- skill-0: Skill 0 viking:\/\/user\/owner\.asd\/skills\/skill-0\/SKILL\.md\n/);
  assert.doesNotMatch(section.text, /skill-3|more Skill/);
  assert.deepEqual(await recall.skillSection(' '), { text: '', skills: [] });
});

test('Skill recall skips /skills/find when private skills root is empty and resumes after forgetSkills', async (t) => {
  let installed = [];
  let findCalls = 0;
  let listCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/api/v1/skills/find')) {
      findCalls += 1;
      return Response.json({ status: 'ok', result: { skills: installed, total: installed.length } });
    }
    if (url.includes('/api/v1/skills?')) {
      listCalls += 1;
      return Response.json({ status: 'ok', result: { skills: installed, root_uri: 'viking://~/skills' } });
    }
    return Response.json({ status: 'error' }, { status: 404 });
  };
  const recall = new OVRecall({ configPath: configFile(t), fetchImpl, logger, skillRecall: true });
  const dm = chatEvent({ chatType: 'p2p', chatId: 'oc-empty', messageId: 'om-e1', content: '查一下技能' });

  // First call checks list (empty) and skips /skills/find; later calls, the push's
  // and a find's, use the cached empty flag.
  assert.equal((await recall.forEventResult(dm)).skills, '');
  assert.equal((await recall.forEventResult(dm)).skills, '');
  assert.deepEqual(await recall.skillSection('查一下技能'), { text: '', skills: [] });
  assert.equal(listCalls, 1);
  assert.equal(findCalls, 0);

  // After installing a skill and invalidating cache, /skills/find runs again.
  installed = [{ name: 'new-skill', description: 'New', root_uri: 'viking://user/owner.asd/skills/new-skill' }];
  recall.forgetSkills();
  assert.match((await recall.forEventResult(dm)).skills, /new-skill/);
  assert.equal(listCalls, 2);
  assert.equal(findCalls, 1);
});
