// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  ImageArchive, imageArchivePlace, imageArchiveRoot, imageFolder, imageKeysOf, isImageArchiveUri, ovMediaPath, pruneOVMedia,
} from '../src/image-archive.mjs';
import { OVUnavailableError } from '../src/ov-connection.mjs';
import { OVRecall } from '../src/ov-recall.mjs';
import { splitImageHits } from '../src/ov-tools.mjs';
import { TOOLS, toolDefinition } from '../src/actions/tools.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const TOKEN = 'runtime-token';
const OWNER = { id: 'ou_owner12345678', target: { user_id: 'ou_owner12345678' } };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const ROOT = imageArchiveRoot('u');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

const imageEvent = (fields = {}) => chatEvent({
  messageId: 'om_pic000000001', chatId: 'oc_team000000001', chatType: 'group', senderId: 'ou_amy000000001', senderName: 'Amy',
  messageType: 'image', content: '[image image_key=img_v3_aaaaaaaa]', createTimeMs: Date.UTC(2026, 11, 19, 8), ...fields,
});

function tempDir(t, prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// An archive over scripted Connectors and OV: `media(input)` answers a
// message.media query (default: the same small PNG), `ov` records each call.
function archiveSetup(t, { media = null, ovFail = null } = {}) {
  const directory = tempDir(t, 'image-archive-');
  const files = path.join(directory, 'media');
  fs.mkdirSync(files);
  const ov = [];
  let clock = Date.UTC(2026, 11, 19, 9);
  const connectors = {
    calls: [],
    async invoke(instance, action, input, timeoutMs) {
      this.calls.push({ instance, action, input, timeoutMs });
      if (media) return media(input);
      const file = path.join(files, `${input.key}.png`);
      fs.writeFileSync(file, PNG);
      return { media: [{ path: file, name: path.basename(file), kind: 'image', mime_type: 'image/png', size: PNG.length }] };
    },
  };
  const connection = {
    headers: { 'Content-Type': 'application/json' },
    async authenticate() { return 'u'; },
    async upload(route, file) {
      ov.push(['upload', route, file.name, file.type, file.data.length]);
      if (ovFail) throw ovFail();
      return { result: { temp_file_id: `tmp-${ov.length}` } };
    },
    async json(route, body) { ov.push(['json', route, body]); return { result: {} }; },
    async send(route, init) {
      ov.push(['send', init.method, decodeURIComponent(route)]);
      return { status: 'ok' };
    },
  };
  const archive = new ImageArchive({ dataDir: path.join(directory, 'data'), connection, connectors, logger: quiet, now: () => clock });
  t.after(() => archive.stop());
  const rows = () => archive.db.prepare('SELECT * FROM images ORDER BY at_ms, ordinal').all();
  return { archive, connectors, ov, rows, files, tick: (ms) => { clock += ms; }, now: () => clock };
}

describe('image archive', () => {
  it('takes the images of a Feishu/Lark image or rich-text message, once each', () => {
    assert.deepEqual(imageKeysOf(imageEvent()), ['img_v3_aaaaaaaa']);
    assert.deepEqual(imageKeysOf(imageEvent({ messageType: 'post',
      content: 'see [image image_key=img_v3_bbbbbbbb] and [image image_key=img_v3_cccccccc] [image image_key=img_v3_bbbbbbbb]' })),
    ['img_v3_bbbbbbbb', 'img_v3_cccccccc']);
    assert.deepEqual(imageKeysOf(imageEvent({ messageType: 'interactive' })), [], 'cards are left out');
    assert.deepEqual(imageKeysOf(imageEvent({ messageType: 'sticker' })), [], 'stickers are left out');
    assert.deepEqual(imageKeysOf(imageEvent({ source: 'slack' })), [], 'Feishu/Lark only');
    assert.deepEqual(imageKeysOf(imageEvent({ kind: 'message.recalled' })), []);
  });

  it('keeps each image in a folder by instance, chat, month and message, and reads that place back', () => {
    const folder = imageFolder(ROOT, { instance: 'lark', chatId: 'oc_a/../b', atMs: Date.UTC(2026, 11, 19), messageId: 'om_x', ordinal: 2 });
    assert.equal(folder, 'viking://user/u/resources/images/lark/oc_a____b/2026-12/om_x-2', 'an id never adds a level');
    assert.deepEqual(imageArchivePlace(`${folder}/image.png`), { instance: 'lark', chat: 'oc_a____b', month: '2026-12', folder });
    assert.deepEqual(imageArchivePlace(`${folder}/.abstract.md`), { instance: 'lark', chat: 'oc_a____b', month: '2026-12', folder });
    assert.deepEqual(imageArchivePlace('viking://~/resources/images/lark/oc_a/.overview.md'),
      { instance: 'lark', chat: 'oc_a', month: null, folder: null }, 'OV\'s own files are no level');
    assert.deepEqual(imageArchivePlace('viking://user/u/resources/images'), { instance: null, chat: null, month: null, folder: null });
    assert.equal(imageArchivePlace('viking://~/resources/imagesX/a'), null);
    assert.equal(imageArchivePlace('viking://~/resources/emails/a'), null);
    assert.ok(isImageArchiveUri('viking://~/resources/images/'));
  });

  it('stores an image with OV\'s description, keeps a repeat once, and deletes it when the last message is recalled', async (t) => {
    const { archive, connectors, ov, rows, tick } = archiveSetup(t);
    assert.equal(archive.observe(imageEvent({ content: 'the new layout [image image_key=img_v3_aaaaaaaa]', messageType: 'post' })), 1);
    assert.equal(archive.observe(imageEvent()), 0, 'the same message is queued once');
    await archive.drain();
    const folder = `${ROOT}/lark/oc_team000000001/2026-12/om_pic000000001-1`;
    assert.deepEqual(connectors.calls.map(({ instance, action, input, timeoutMs }) => [instance, action, input, timeoutMs]),
      [['lark', 'message.media', { message_id: 'om_pic000000001', key: 'img_v3_aaaaaaaa' }, 60_000]]);
    assert.deepEqual(ov, [
      ['upload', '/api/v1/resources/temp_upload', 'image.png', 'image/png', PNG.length],
      ['json', '/api/v1/resources', { temp_file_id: 'tmp-1', to: folder, source_name: 'image.png', wait: false, processing_mode: 'semantic_and_vectors' }],
    ]);
    const [stored] = rows();
    assert.equal(stored.status, 'stored');
    assert.equal(stored.uri, `${folder}/image.png`);
    assert.equal(stored.caption, 'the new layout');
    assert.equal(stored.sender_name, 'Amy');

    // The same picture again in that chat points at the stored one.
    tick(1_000);
    archive.observe(imageEvent({ messageId: 'om_pic000000002', createTimeMs: Date.UTC(2026, 11, 19, 10) }));
    await archive.drain();
    assert.equal(ov.length, 2, 'nothing uploaded again');
    assert.deepEqual(rows().map((row) => [row.message_id, row.status, row.folder]),
      [['om_pic000000001', 'stored', folder], ['om_pic000000002', 'duplicate', folder]]);
    assert.equal(archive.describe([folder]).get(folder).message_id, 'om_pic000000001', 'the first message that sent it');

    // A recall leaves the picture while another message still shows it.
    const recall = (target) => chatEvent({ kind: 'message.recalled', messageId: `rc_${target}`, messageType: 'recall', parentId: target,
      chatId: 'oc_team000000001' });
    archive.observe(recall('om_pic000000001'));
    await archive.drain();
    assert.equal(ov.length, 2, 'not deleted: the repeat still points at it');
    assert.equal(archive.describe([folder]).get(folder).message_id, 'om_pic000000002');
    archive.observe(recall('om_pic000000002'));
    await archive.drain();
    assert.deepEqual(ov.at(-1), ['send', 'DELETE', `/api/v1/fs?uri=${folder}&recursive=true`]);
    assert.deepEqual(rows().map((row) => row.status), ['recalled', 'recalled']);
    assert.equal(archive.describe([folder]).size, 0);
  });

  it('deletes a picture again when its message is recalled while it is being stored', async (t) => {
    let archive;
    const recall = chatEvent({ kind: 'message.recalled', messageId: 'rc_om_pic000000001', messageType: 'recall', parentId: 'om_pic000000001',
      chatId: 'oc_team000000001' });
    const state = archiveSetup(t, { media: (input) => {
      archive.observe(recall);
      const file = path.join(state.files, `${input.key}.png`);
      fs.writeFileSync(file, PNG);
      return { media: [{ path: file, name: path.basename(file), kind: 'image', mime_type: 'image/png', size: PNG.length }] };
    } });
    ({ archive } = state);
    archive.observe(imageEvent());
    await archive.drain();
    const folder = `${ROOT}/lark/oc_team000000001/2026-12/om_pic000000001-1`;
    assert.deepEqual(state.ov.map((call) => call[0]), ['upload', 'json', 'send']);
    assert.deepEqual(state.ov.at(-1), ['send', 'DELETE', `/api/v1/fs?uri=${folder}&recursive=true`]);
    assert.deepEqual(state.rows().map((row) => row.status), ['recalled']);
    archive.observe(recall);
    await archive.drain();
    assert.equal(state.ov.length, 3, 'a recall seen twice deletes once');
  });

  it('skips what is not a storable picture, retries a failed download a few times and an unreachable OV for longer', async (t) => {
    const big = archiveSetup(t, { media: () => ({ media: [{ path: '/nowhere', name: 'x.png', kind: 'image', mime_type: 'image/png', size: 21 * 1024 * 1024 }] }) });
    big.archive.observe(imageEvent());
    await big.archive.drain();
    assert.deepEqual(big.rows().map((row) => [row.status, row.reason]), [['skipped', 'too large']]);

    const file = archiveSetup(t, { media: () => ({ media: [{ path: '/nowhere', name: 'a.pdf', kind: 'file', mime_type: 'application/pdf', size: 3 }] }) });
    file.archive.observe(imageEvent());
    await file.archive.drain();
    assert.deepEqual(file.rows().map((row) => row.status), ['skipped']);

    const broken = archiveSetup(t, { media: () => { throw new Error('lark-cli: 230002 bot not in chat'); } });
    broken.archive.observe(imageEvent());
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await broken.archive.drain();
      broken.tick(60 * 60_000);
    }
    assert.equal(broken.connectors.calls.length, 3);
    assert.deepEqual(broken.rows().map((row) => [row.status, row.attempts]), [['failed', 3]]);

    const down = archiveSetup(t, { ovFail: () => new OVUnavailableError('OpenViking request failed or timed out') });
    down.archive.observe(imageEvent());
    await down.archive.drain();
    const [waiting] = down.rows();
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.next_at_ms, down.now() + 30_000, 'tried again later');
    await down.archive.drain();
    assert.equal(down.connectors.calls.length, 1, 'not before it is due');

    const refused = archiveSetup(t, { ovFail: () => new OVUnavailableError('OpenViking request failed (HTTP 400)', 400) });
    refused.archive.observe(imageEvent());
    await refused.archive.drain();
    assert.deepEqual(refused.rows().map((row) => row.status), ['failed'], 'OV refusing it is final');
  });

  it('stops taking rows once stopped and closes when the row in progress is done', async (t) => {
    const { archive, connectors } = archiveSetup(t);
    archive.observe(imageEvent());
    archive.start();
    const running = archive.running;
    archive.stop();
    assert.ok(!archive.closed, 'open while a row is in progress');
    await running;
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(archive.closed);
    assert.equal(connectors.calls.length, 1, 'the row in progress finished');
    assert.equal(archive.observe(imageEvent({ messageId: 'om_pic000000003' })), 0);
    assert.equal(archive.wake(), null, 'nothing starts after stop');
  });

  it('keeps downloaded copies beside the Connectors\' media, pruned after the retention', (t) => {
    const directory = tempDir(t, 'image-media-');
    const file = ovMediaPath(directory, `${ROOT}/lark/oc_a/2026-12/om_a-1/image.png`, 'image/png');
    assert.match(path.basename(file), /^ov-[a-f0-9]{24}\.png$/);
    fs.writeFileSync(file, PNG);
    const old = new Date(Date.now() - 10 * 86_400_000);
    fs.utimesSync(file, old, old);
    assert.equal(pruneOVMedia(directory, 86_400_000), 1);
    assert.ok(!fs.existsSync(file));
  });
});

describe('searching around the stored pictures', () => {
  it('takes the pictures out of a result and keeps the best other hits up to the limit', () => {
    const picture = `${ROOT}/lark/oc_a/2026-12/om_a-1`;
    const result = {
      memories: [{ uri: 'viking://user/u/memories/m1.md', score: 0.5 }, { uri: 'viking://user/u/memories/m2.md', score: 0.2 }],
      resources: [{ uri: `${picture}/.abstract.md`, score: 0.9 }, { uri: 'viking://user/u/resources/doc.md', score: 0.4 }],
      skills: [],
    };
    const { rest, images } = splitImageHits(result, 2);
    assert.deepEqual(rest.memories.map((hit) => hit.uri), ['viking://user/u/memories/m1.md']);
    assert.deepEqual(rest.resources.map((hit) => hit.uri), ['viking://user/u/resources/doc.md']);
    assert.deepEqual(images.map((hit) => hit.place.folder), [picture]);
  });

  it('adds the picture inputs to find, search, read and list only where the instance keeps pictures', () => {
    const tool = (name) => TOOLS.find((entry) => entry.name === name);
    for (const name of ['openviking_find', 'openviking_search']) {
      assert.equal(toolDefinition(tool(name)), tool(name), 'unchanged when off');
      const on = toolDefinition(tool(name), { imageArchive: true });
      assert.deepEqual(Object.keys(on.inputSchema.properties).filter((key) => ['images', 'image', 'for_event'].includes(key)), ['images', 'image', 'for_event']);
      assert.deepEqual(on.inputSchema.required, [], 'a picture alone is a query');
      assert.match(on.description, /With images: true it searches only the pictures people sent in chats/);
    }
    const read = toolDefinition(tool('openviking_read'), { imageArchive: true });
    assert.ok(read.inputSchema.properties.for_event);
    assert.deepEqual(read.inputSchema.required, ['uri']);
    assert.match(read.description, /comes back as a local file/);
    assert.ok(toolDefinition(tool('openviking_list'), { imageArchive: true }).inputSchema.properties.for_event);
  });

  it('never shows the pictures in automatic recall', async (t) => {
    const directory = tempDir(t, 'image-recall-');
    const configPath = path.join(directory, 'ov.json');
    fs.writeFileSync(configPath, JSON.stringify({ url: 'http://ov.test' }));
    const entries = [
      { uri: `${ROOT}/lark/oc_a/2026-12/om_a-1/.abstract.md`, category: 'resource', score: 0.9, abstract: 'a whiteboard photo' },
      { uri: 'viking://user/u/resources/doc.md', category: 'resource', score: 0.8, abstract: 'the release plan' },
    ];
    const fetchImpl = async (url) => {
      const body = String(url).endsWith('/api/v1/search/search') ? { status: 'ok', result: { entries } } : { status: 'ok', result: [] };
      return new Response(JSON.stringify(body), { status: 200 });
    };
    const recall = new OVRecall({ configPath, autoRecall: true, logger: quiet, fetchImpl });
    let reported;
    await recall.forEvent(chatEvent({ content: 'where is the release plan' }), { owner: true, report: (value) => { reported = value; } });
    assert.deepEqual(reported.hits.map((hit) => hit.uri), ['viking://user/u/resources/doc.md']);
  });
});

describe('the picture tools', () => {
  // An ActionService over a real archive (scripted Connectors and OV) and a
  // scripted tool client that records each OV call.
  async function serviceSetup(t, { imageArchive = true, over = {} } = {}) {
    const { archive } = archiveSetup(t);
    const directory = tempDir(t, 'image-actions-');
    const workspace = path.join(directory, 'workspace');
    fs.mkdirSync(workspace);
    const store = new Store(path.join(directory, 'state.sqlite3'), quiet);
    t.after(() => store.close());
    store.initializeCognition('codex', TOKEN);
    const ov = [];
    const ovTools = {
      async find(input, options) { ov.push(['find', input, options]); return over.find ? over.find(input) : { text: 'No matching context found.', data: { hits: [], total: 0 } }; },
      async search(input, options) { ov.push(['search', input, options]); return { text: 'No matching context found.', data: { hits: [], total: 0 } }; },
      async results(kind, input) { ov.push(['results', kind, input]); return over.results ? over.results(input) : {}; },
      async read(input) { ov.push(['read', input]); return { text: 'text', data: {} }; },
      async list(input, options) { ov.push(['list', input, options]); return { text: '(no entries)', data: { entries: [] } }; },
      async downloadImage(uri) { ov.push(['download', uri]); return PNG; },
    };
    const service = new ActionService({
      hasTurnInput: () => true,
      config: { workspace, tempDir: path.join(directory, 'tmp'), maxReplyChars: 1_000, channel: 'lark', imageArchive },
      store, connectors: fakeConnectors({ ids: ['lark'], owners: { lark: OWNER } }), ovTools, imageArchive: archive, logger: quiet,
    });
    // Two pictures stored: one in the team group, one in another group.
    for (const [messageId, chatId, key] of [['om_pic000000001', 'oc_team000000001', 'img_v3_aaaaaaaa'], ['om_pic000000002', 'oc_other00000001', 'img_v3_bbbbbbbb']]) {
      archive.observe(imageEvent({ messageId, chatId, content: `[image image_key=${key}]` }));
    }
    await archive.drain();
    const folders = archive.db.prepare('SELECT folder FROM images ORDER BY message_id').all().map((row) => row.folder);
    const call = (tool, input) => service.call(tool, input, { authority: TOKEN });
    const line = (fields) => { store.ingest(chatEvent(fields)); return `message:${fields.messageId}`; };
    return { service, store, ov, call, line, folders, workspace, directory, archive };
  }

  it('searches the pictures of the asking chat, or of every chat for the owner in a direct chat', async (t) => {
    const hits = (folders) => ({ resources: folders.flatMap((folder) => [
      { uri: `${folder}/.abstract.md`, score: 0.8, abstract: 'An architecture diagram with three services.' },
      { uri: `${folder}/image.png`, score: 0.6 },
    ]) });
    let folders = [];
    const state = await serviceSetup(t, { over: { results: () => hits(folders) } });
    ({ folders } = state);
    const [team, other] = folders;

    const owner = state.line({ messageId: 'om_dm0000000001', chatId: 'oc_dm00000000001', chatType: 'p2p', senderId: OWNER.id });
    const all = await state.call('openviking_find', { query: '架构图', images: true, for_event: owner });
    assert.deepEqual(state.ov.at(-1), ['results', 'find', { query: '架构图', image_url: null, limit: 30, min_score: undefined, target_uri: ROOT }]);
    assert.deepEqual(all.data.pictures.map((picture) => picture.uri), [`${team}/image.png`, `${other}/image.png`]);
    assert.match(all.text, /\[picture, ranking score=0\.8\] viking:\/\/user\/u\/resources\/images\/lark\/oc_team000000001\/2026-12\/om_pic000000001-1\/image\.png\n    sent by Amy in chat=oc_team000000001 \(group\) at 2026-12-19T08:00Z, message_id=om_pic000000001 image_key=img_v3_aaaaaaaa\n    An architecture diagram with three services\./);

    const group = state.line({ messageId: 'om_grp0000000001', chatId: 'oc_team000000001', chatType: 'group', senderId: 'ou_bob000000001' });
    const own = await state.call('openviking_search', { query: '架构图', images: true, for_event: group });
    assert.equal(state.ov.at(-1)[2].target_uri, `${ROOT}/lark/oc_team000000001`);
    assert.deepEqual(own.data.pictures.map((picture) => picture.uri), [`${team}/image.png`], 'another chat\'s picture never comes back');

    // The owner in a group is held to that group too.
    const ownerInGroup = state.line({ messageId: 'om_grp0000000002', chatId: 'oc_team000000001', chatType: 'group', senderId: OWNER.id });
    await state.call('openviking_find', { query: '架构图', images: true, for_event: ownerInGroup });
    assert.equal(state.ov.at(-1)[2].target_uri, `${ROOT}/lark/oc_team000000001`);

    await assert.rejects(state.call('openviking_find', { query: '架构图', images: true }), { code: 'invalid_input', message: /Pass for_event/ });
    await assert.rejects(state.call('openviking_find', { images: true, for_event: group }), { code: 'invalid_input', message: /Pass query, image, or both/ });
    await assert.rejects(state.call('openviking_search', { query: 'x', images: true, search_type: 'keywords', for_event: group }), { code: 'invalid_input' });
  });

  it('searches with a picture: a local file goes inline, a stored one by its uri within reach', async (t) => {
    const state = await serviceSetup(t);
    const [team, other] = state.folders;
    fs.writeFileSync(path.join(state.workspace, 'shot.png'), PNG);
    const group = state.line({ messageId: 'om_grp0000000001', chatId: 'oc_team000000001', chatType: 'group', senderId: 'ou_bob000000001' });
    const found = await state.call('openviking_find', { image: 'shot.png', for_event: group });
    assert.equal(found.text, 'No matching pictures found.');
    assert.equal(state.ov.at(-1)[2].image_url, `data:image/png;base64,${PNG.toString('base64')}`);
    await state.call('openviking_find', { image: `${team}/image.png`, for_event: group });
    assert.equal(state.ov.at(-1)[2].image_url, `${team}/image.png`);
    await assert.rejects(state.call('openviking_find', { image: `${other}/image.png`, for_event: group }), { code: 'outside_reach' });
    const outside = path.join(state.directory, 'elsewhere.png');
    fs.writeFileSync(outside, PNG);
    await assert.rejects(state.call('openviking_find', { image: outside, for_event: group }), { code: 'invalid_input', message: /workspace or one get_message_media returned/ });
    await assert.rejects(state.call('openviking_find', { image: 'notes.md', for_event: group }), { code: 'invalid_input', message: /picture file/ });
  });

  it('leaves the pictures out of other searches and says how many matched, only where the instance keeps them', async (t) => {
    const answer = () => ({ text: 'Found 1.', data: { hits: [{ uri: 'viking://user/u/resources/doc.md' }], total: 1, pictures: 2 } });
    const on = await serviceSetup(t, { over: { find: answer } });
    const found = await on.call('openviking_find', { query: 'release plan' });
    assert.deepEqual(on.ov.at(-1), ['find', { query: 'release plan' }, { extra: 5 }]);
    assert.match(found.text, /Also matched 2 picture\(s\) people sent in chats; search again with images: true and for_event to see them\.$/);

    const off = await serviceSetup(t, { imageArchive: false, over: { find: answer } });
    const plain = await off.call('openviking_find', { query: 'release plan' });
    assert.deepEqual(off.ov.at(-1), ['find', { query: 'release plan' }, { extra: 0 }]);
    assert.equal(plain.text, 'Found 1.');
    assert.equal(plain.data.pictures, undefined);
  });

  it('reads a stored picture as a local file, and lists or reads the archive only within reach', async (t) => {
    const state = await serviceSetup(t);
    const [team, other] = state.folders;
    const group = state.line({ messageId: 'om_grp0000000001', chatId: 'oc_team000000001', chatType: 'group', senderId: 'ou_bob000000001' });
    const read = await state.call('openviking_read', { uri: `${team}/image.png`, for_event: group });
    const [item] = read.media;
    assert.equal(item.mime_type, 'image/png');
    assert.equal(path.dirname(item.path), path.join(state.directory, 'tmp', 'media'));
    assert.deepEqual(fs.readFileSync(item.path), PNG);
    assert.deepEqual(state.ov.at(-1), ['download', `${team}/image.png`]);
    await state.call('openviking_read', { uri: `${team}/.abstract.md`, for_event: group });
    assert.deepEqual(state.ov.at(-1), ['read', { uri: `${team}/.abstract.md` }], 'its description is text');

    await assert.rejects(state.call('openviking_read', { uri: `${other}/image.png`, for_event: group }), { code: 'outside_reach' });
    await assert.rejects(state.call('openviking_read', { uri: `${other}/.abstract.md`, for_event: group }), { code: 'outside_reach' });
    await assert.rejects(state.call('openviking_read', { uri: `${team}/image.png` }), { code: 'invalid_input', message: /Pass for_event/ });
    await assert.rejects(state.call('openviking_list', { uri: ROOT, for_event: group }), { code: 'outside_reach' });
    await state.call('openviking_list', { uri: `${ROOT}/lark/oc_team000000001`, for_event: group });
    assert.equal(state.ov.at(-1)[2].hide, null);

    // Above the archive no for_event is needed: the pictures are left out.
    await state.call('openviking_list', { uri: 'viking://user/u/resources', recursive: true });
    const [, input, { hide }] = state.ov.at(-1);
    assert.deepEqual(input, { uri: 'viking://user/u/resources', recursive: true });
    assert.ok(hide(`${team}/image.png`));
    assert.ok(!hide('viking://user/u/resources/doc.md'));
  });

  it('gives a worker the reach of the chat its task was asked in', async (t) => {
    const { service } = await serviceSetup(t);
    const round = { origin_instance: 'lark', requester_id: OWNER.id, origin_chat: 'oc_dm00000000001', origin_chat_type: 'p2p' };
    service.tasks = { get: () => ({ id: 't1' }), roundOf: () => round };
    assert.deepEqual(service.imageScope({}, { task: 't1' }), { all: true });
    round.origin_chat_type = 'group';
    assert.deepEqual(service.imageScope({}, { task: 't1' }), { all: false, instance: 'lark', chat: 'oc_dm00000000001' });
    round.origin_chat = null;
    assert.throws(() => service.imageScope({}, { task: 't1' }), { code: 'outside_reach' });
  });
});
