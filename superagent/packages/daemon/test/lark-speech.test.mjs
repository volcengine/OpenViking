// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { gzipSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { ActionService } from '../src/actions/service.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';
import { larkConnectors, larkSuccess } from './action-fixture.mjs';
import { decodeVoice, recognize, synthesize } from '../src/volc-speech.mjs';
import { supportsFileModes } from '../src/platform/index.mjs';

const owner = 'ou_owner12345678';
const friend = 'ou_friend12345678';
const token = 'test-authority';
const settings = { apiKey: 'test-only', voiceId: 'test_voice', resourceId: 'volc.seedasr.sauc.duration' };
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const voice = { messageType: 'audio', senderId: owner, content: '[audio file_key=file_voicetest]' };
const decision = { decision_id: 'message:om-test', text: '好的' };
const read = { message_id: 'om-test' };
function ogg() {
  const bytes = Buffer.alloc(80);
  bytes.write('OggS');
  bytes[26] = 1;
  bytes.write('OpusHead', 28);
  bytes.write('OggS', 45);
  bytes.writeBigUInt64LE(48_000n, 51);
  return bytes;
}

function setup(t, enabled = true) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'speech-'));
  const workspace = path.join(dataDir, 'workspace');
  const tempDir = path.join(dataDir, 'tmp');
  fs.mkdirSync(workspace);
  if (enabled) fs.writeFileSync(path.join(dataDir, 'voice.json'), JSON.stringify(settings), { mode: 0o600 });
  const store = new Store(path.join(dataDir, 'db'), logger);
  store.initializeCognition('codex', token);
  const state = { downloads: 0, sends: 0, asr: 0, tts: 0, workspace, tempDir };
  const connectors = larkConnectors({ tempDir, run: async (_, args, options) => {
    if (args.includes('+messages-resources-download')) {
      state.downloads++;
      const file = path.join(options.cwd, args[args.indexOf('--output') + 1]);
      fs.writeFileSync(file, state.bad ? 'bad' : ogg());
      return larkSuccess({ saved_path: file });
    }
    assert.ok(args.includes('--audio'));
    state.sends++;
    if (state.fail) throw new Error('mock failure');
    return larkSuccess({ message_id: 'om_delivery12345' });
  } });
  connectors.owner = () => ({ id: owner });
  const service = new ActionService({ config: { dataDir, tempDir, workspace, maxReplyChars: 500, channel: 'lark' },
    store, connectors, logger, hasTurnInput: seq => state.seq === seq });
  if (service.speech) service.speech.provider = {
    decodeVoice: async () => Buffer.alloc(32000),
    recognize: async () => {
      state.asr++;
      assert.deepEqual(fs.readdirSync(path.join(tempDir, 'voice-in')), []);
      return '请用语音回复';
    },
    synthesize: async (text) => { state.tts++; state.lastSpeech = text; return state.bad ? Buffer.from('bad') : ogg(); },
  };
  state.ingest = (changes = {}) => {
    const event = chatEvent({ ...voice, ...changes });
    state.seq = store.ingest(event).inbound.seq;
    return event;
  };
  state.service = service;
  state.call = (tool, input) => service.call(tool, input, { authority: token });
  t.after(async () => { await service.close(); store.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return state;
}

test('voice is opt-in and limited to person messages in Lark direct or group chats', async t => {
  const off = setup(t, false);
  assert.equal(off.service.tools().some(x => x.name === 'transcribe_voice'), false);
  const s = setup(t);
  assert.ok(s.service.tools().some(x => x.name === 'synthesize_speech'));
  for (const [i, change] of [{ senderType: 'app' }, { external: true }, { chatType: 'doc_comment' }].entries()) {
    const message_id = 'om_test' + i;
    const event = s.ingest({ ...change, messageId: message_id });
    assert.equal(s.service.prepareVoice(event), null);
    await assert.rejects(s.call('transcribe_voice', { message_id }), { code: 'voice_scope' });
    await assert.rejects(s.call('synthesize_speech', { decision_id: event.eventId, text: '好的' }), { code: 'voice_scope' });
  }
  const text = s.ingest({ messageId: 'om_text0', messageType: 'text', content: '你好' });
  assert.equal(s.service.prepareVoice(text), null);
  await assert.rejects(s.call('transcribe_voice', { message_id: text.messageId }), { code: 'voice_scope' });
  assert.equal(s.downloads + s.tts, 0);
});

test('prefetch joins ASR, original removed before cloud request, TTS sends only via normal delivery', async t => {
  const s = setup(t);
  const event = s.ingest();
  const line = s.service.prepareVoice(event);
  assert.match(line().content, /transcribe_voice/);
  const r = await s.call('transcribe_voice', read);
  assert.deepEqual(r.data, { text: '请用语音回复', duration_ms: 1000 });
  assert.match(line().content, /请用语音回复/);
  assert.equal(event.content, voice.content);
  assert.equal(s.asr, 1);
  assert.equal(s.downloads, 1);
  await assert.rejects(s.call('synthesize_speech', { decision_id: event.eventId, text: 'https://example.org' }), { code: 'voice_format' });
  const { data } = await s.call('synthesize_speech', { decision_id: event.eventId, text: '好的' });
  const file = path.join(s.workspace, data.file_path);
  assert.ok(fs.existsSync(file));
  if (supportsFileModes) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(s.sends, 0);
  assert.deepEqual((await s.call('synthesize_speech', { decision_id: event.eventId, text: '好的' })).data, data);
  assert.equal(s.tts, 1);
  const reply = { ...read, file_path: data.file_path, decision_id: event.eventId };
  s.fail = true;
  await assert.rejects(s.call('reply_message', reply));
  assert.ok(fs.existsSync(file));
  s.fail = false;
  await s.call('reply_message', reply);
  assert.equal(s.sends, 2);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(fs.readdirSync(path.join(s.tempDir, 'voice-upload', 'outbox')), []);
});

test('failed downloads and failed synthesis leave no partial files, sweep only removes owned files', async t => {
  const s = setup(t);
  s.ingest();
  s.bad = true;
  await assert.rejects(s.call('transcribe_voice', read), { code: 'voice_unavailable' });
  assert.deepEqual(fs.readdirSync(path.join(s.tempDir, 'voice-in')), []);
  s.bad = false;
  await s.call('transcribe_voice', read);
  s.bad = true;
  await assert.rejects(s.call('synthesize_speech', decision), { code: 'voice_unavailable' });
  const out = path.join(s.workspace, '.ov-voice', 'out');
  assert.deepEqual(fs.readdirSync(out), []);
  s.bad = false;
  const { data } = await s.call('synthesize_speech', decision);
  const file = path.join(s.workspace, data.file_path);
  fs.writeFileSync(path.join(out, 'keep.opus'), 'unrelated');
  const now = Date.now();
  s.service.speech.sweep(now + 14 * 60_000);
  assert.ok(fs.existsSync(file));
  s.service.speech.sweep(now + 16 * 60_000);
  assert.deepEqual(fs.readdirSync(out), ['keep.opus']);
});

test('ASR sends PCM in signed frames and only returns the final full result', async () => {
  const sent = [];
  class Socket extends EventEmitter {
    constructor(url, options) {
      super();
      assert.match(url, /bigmodel_nostream$/);
      assert.equal(options.headers['X-Api-Resource-Id'], settings.resourceId);
      queueMicrotask(() => this.emit('open'));
    }
    send(bytes) {
      const seq = bytes.readInt32BE(4);
      sent.push(seq);
      assert.equal(bytes.readUInt32BE(8), bytes.length - 12);
      const json = gzipSync(JSON.stringify({ result: { text: seq < 0 ? '完整' : '暂时' } }));
      const head = Buffer.alloc(12);
      head.set([0x11, seq < 0 ? 0x93 : 0x91, 0x11, 0]);
      head.writeInt32BE(seq, 4);
      head.writeUInt32BE(json.length, 8);
      this.emit('message', Buffer.concat([head, json]));
    }
    terminate() {}
  }
  assert.equal(await recognize(Buffer.alloc(6401), settings, { Socket, interval: 1 }), '完整');
  assert.deepEqual(sent, [1, 2, -3]);
});

test('TTS handles split JSONL, missing final and upstream errors', async () => {
  const stream = ['{"event":"ready"}\n{"event":"au', 'dio","audio":"YQ=="}\n{"event":"audio","audio":"Yg=="}\n'];
  const bodies = [];
  const request = tail => async (url, options) => {
    assert.ok(url.endsWith('/test_voice/streaming'));
    const body = JSON.parse(options.body);
    bodies.push(body);
    assert.equal(body.model_id, 'doubao-seed-tts-3.0');
    assert.equal(body.output_format.format, 'ogg_opus');
    assert.equal(body.enable_inline_tag, true);
    assert.equal(body.fidelity_boost, false);
    return { ok: true, body: [...stream, tail].map(s => Buffer.from(s)) };
  };
  assert.equal((await synthesize('你好', settings, request('{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}'))).toString(), 'ab');
  for (const tail of ['', '{"event":"error"}', '{"event":"final","reason":"failure"}']) {
    await assert.rejects(synthesize('你好', settings, request(tail)));
  }
  await synthesize('[开心] 太好了 [笑声]', settings, request('{"event":"final","reason":"TTS_STREAM_FINAL_REASON_CLOSED"}'));
  assert.equal(bodies.at(-1).text, '[开心] 太好了 [笑声]');
});

test('ffmpeg decodes a real Ogg Opus sample to mono 16 kHz without a PCM file', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-decode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.opus');
  const result = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'libopus', file]);
  if (result.error?.code === 'ENOENT') return t.skip('no ffmpeg');
  assert.equal(result.status, 0);
  const pcm = await decodeVoice(file);
  assert.ok(Math.abs(pcm.length - 32000) < 32);
});

test('synthesized voice can be sent to a chosen chat through normal delivery and cleans up', async t => {
  const s = setup(t);
  const event = s.ingest({ chatId: 'oc_owner_dm' });
  const { data } = await s.call('synthesize_speech', { decision_id: event.eventId, text: '[开心] 早安' });
  const file = path.join(s.workspace, data.file_path);
  assert.ok(fs.existsSync(file));
  s.fail = true;
  await assert.rejects(s.call('send_message', { chat_id: 'oc_group_target', file_path: data.file_path, decision_id: event.eventId }));
  assert.ok(fs.existsSync(file));
  s.fail = false;
  const result = await s.call('send_message', { chat_id: 'oc_group_target', file_path: data.file_path, decision_id: event.eventId });
  assert.match(result.text, /oc_group_target/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(s.sends, 2);
  assert.deepEqual(fs.readdirSync(path.join(s.tempDir, 'voice-upload', 'outbox')), []);
});

test('model decides whether to use voice for text or unrequested voice replies', async t => {
  const s = setup(t);
  const textFirst = s.ingest({ messageId: 'om_text_first', messageType: 'text', content: '今天天气怎么样' });
  const { data: textData } = await s.call('synthesize_speech', { decision_id: textFirst.eventId, text: '[开心] 今天晴天，适合出门。' });
  assert.ok(fs.existsSync(path.join(s.workspace, textData.file_path)));
  assert.equal(s.lastSpeech, '[开心] 今天晴天，适合出门。');
  assert.equal(s.asr, 0);
  const groupText = s.ingest({ chatId: 'oc_group_text', chatType: 'group', senderId: friend, messageId: 'om_group_text', messageType: 'text', content: '讲两句' });
  const { data: groupData } = await s.call('synthesize_speech', { decision_id: groupText.eventId, text: '好的，讲两句。' });
  assert.ok(fs.existsSync(path.join(s.workspace, groupData.file_path)));
  const unrequestedVoice = s.ingest({ messageId: 'om_voice_unrequested' });
  const { data: voiceData } = await s.call('synthesize_speech', { decision_id: unrequestedVoice.eventId, text: '听到了。' });
  assert.ok(fs.existsSync(path.join(s.workspace, voiceData.file_path)));
  await assert.rejects(s.call('synthesize_speech', { decision_id: unrequestedVoice.eventId, text: '这里有链接 https://example.org' }), { code: 'voice_format' });
  await assert.rejects(s.call('synthesize_speech', { decision_id: unrequestedVoice.eventId, text: '第一行\n第二行' }), { code: 'voice_format' });
});

test('group and other-person voices prefetch and reply through normal delivery', async t => {
  const s = setup(t);
  s.service.speech.provider.recognize = async () => '请用语音回复我';
  const groupVoice = s.ingest({ chatId: 'oc_group_voice', chatType: 'group', senderId: friend, messageId: 'om_group_voice' });
  const line = s.service.prepareVoice(groupVoice);
  assert.ok(line);
  assert.match(line().content, /transcribe_voice/);
  const r = await s.call('transcribe_voice', { message_id: groupVoice.messageId });
  assert.deepEqual(r.data, { text: '请用语音回复我', duration_ms: 1000 });
  assert.match(line().content, /请用语音回复我/);
  const { data } = await s.call('synthesize_speech', { decision_id: groupVoice.eventId, text: '好的' });
  const file = path.join(s.workspace, data.file_path);
  assert.ok(fs.existsSync(file));
  await s.call('reply_message', { message_id: groupVoice.messageId, file_path: data.file_path, decision_id: groupVoice.eventId });
  assert.equal(fs.existsSync(file), false);

  const dm = s.ingest({ chatId: 'oc_dm_friend', chatType: 'p2p', senderId: friend, messageId: 'om_friend_dm' });
  const dmLine = s.service.prepareVoice(dm);
  assert.ok(dmLine);
  assert.match(dmLine().content, /transcribe_voice/);
  const dmR = await s.call('transcribe_voice', { message_id: dm.messageId });
  assert.equal(dmR.data.text, '请用语音回复我');
  assert.match(dmLine().content, /请用语音回复我/);
});

test('sweep reclaims abandoned voice downloads and upload snapshots only', t => {
  const s = setup(t);
  const root = s.service.speech.snapshotRoot('.ov-voice/out/test.opus');
  const incoming = path.join(s.tempDir, 'voice-in');
  const outgoing = path.join(root, 'outbox');
  for (const [dir, prefix] of [[incoming, 'asr-'], [outgoing, 'upload-']]) {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.mkdtempSync(path.join(dir, prefix));
    fs.mkdirSync(path.join(dir, 'keep'));
  }
  s.service.speech.sweep(Date.now() + 16 * 60_000);
  for (const dir of [incoming, outgoing]) assert.deepEqual(fs.readdirSync(dir), ['keep']);
});

test('a symlinked output directory cannot receive synthesized speech', async t => {
  if (!supportsFileModes) return t.skip();
  const s = setup(t);
  s.ingest();
  await s.call('transcribe_voice', read);
  const target = path.join(s.workspace, 'target');
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, path.join(s.workspace, '.ov-voice'));
  await assert.rejects(s.call('synthesize_speech', decision), { code: 'voice_unavailable' });
  assert.deepEqual(fs.readdirSync(target), []);
});
