// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { FillerRecords, Fillers, pitch, shape } from '../src/lark-meeting/fillers.mjs';
import { LarkMeetingClient, Room, spokenLength } from '../src/lark-meeting/client.mjs';
import { decode, encode, MeetingAudio } from '../src/lark-meeting/realtime.mjs';
import { parseAsrFrame, synthesize } from '../src/lark-meeting/speech.mjs';
import { overlap } from '../src/lark-meeting/text.mjs';
import { MeetingVoice, speakable, splitAt, splitSentences } from '../src/lark-meeting/voice.mjs';
import { childConfig, connectorInstances } from '../src/connectors/process.mjs';
import { assembleConversationPolicy } from '../src/conversation-policy.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function voice(t, { seconds = 0.2, timed, fillers, slow = 0, fails = false, broken = () => false } = {}) {
  const log = { sent: [], frames: 0, clears: 0, said: [], speakers: [], fed: [] };
  let hear;
  const it = new MeetingVoice({
    speech: { speaker: 'default' }, logger, fillers,
    play: (pcm) => { log.frames += 1; (log.pcm ??= []).push(pcm[0]); }, clear: () => { log.clears += 1; }, onText: (text) => log.sent.push(text),
    recognizer: ({ onText }) => { hear = onText; return { feed: (pcm) => log.fed.push(pcm), close() {} }; },
    async* synthesizer(text, { speaker, session, onWords }) {
      log.said.push(text);
      (log.sessions ??= []).push(session);
      log.speakers.push(speaker);
      if (slow) await sleep(slow);
      if (fails || broken(session)) throw new Error('no voice');
      yield Buffer.alloc(seconds * 48_000);
      if (timed) onWords(timed(text));
    },
  });
  it.setSpeakable(true);
  t.after(() => it.close());
  return { it, log, hear: (kind, text) => hear(kind, text) };
}

test('a voice holds for the message that names it', async (t) => {
  const { it, log } = voice(t);
  await it.say('换个声音', 2_000, 'other');
  await it.say('换回来了', 2_000);
  await it.say('接着说', 2_000);
  assert.deepEqual(log.speakers, ['other', 'default', 'default']);
  assert.ok(log.sessions[1] === log.sessions[2] && log.sessions[0] !== log.sessions[1], 'each voice goes on from itself');
});

test('a broken synthesis session is left behind and the reply still said', async (t) => {
  let bad;
  const { it, log } = voice(t, { broken: (session) => session && session === bad });
  await it.say('第一句', 2_000);
  [bad] = log.sessions;
  await it.say('第二句。第三句', 2_000);
  await it.tail;
  await it.say('第四句', 2_000);
  assert.deepEqual(it.said, ['第四句']);
  assert.deepEqual([...log.said].sort(), ['第一句', '第三句', '第三句', '第二句。', '第二句。', '第四句'].sort());
  assert.ok(log.sessions.at(-1) && log.sessions.at(-1) !== bad, 'the next reply starts a new session');
});

test('sentences said without a pause are one message', async (t) => {
  const { log, hear } = voice(t);
  hear('final', '帮我给小王');
  await sleep(200);
  hear('partial', '发个');
  await sleep(800);
  assert.deepEqual(log.sent, []);
  hear('final', '发个消息');
  await sleep(700);
  assert.deepEqual(log.sent, ['帮我给小王\n发个消息']);
});

test('a reply is spoken in real time, stops when talked over, and the next message says what was heard', async (t) => {
  const { it, log, hear } = voice(t, { seconds: 1 });
  await it.say('**发好了。**还有一件事。最后一句', 2_000);
  await sleep(400);
  assert.ok(log.frames >= 8 && log.frames <= 13, `${log.frames} frames in 0.4 s`);
  hear('final', '嗯');
  assert.equal(log.clears, 0, 'a listening noise does not interrupt');
  hear('partial', '我插一个问题');
  const { frames } = log;
  hear('final', '我插一个问题');
  assert.equal(log.clears, 1);
  await sleep(700);
  assert.equal(log.frames, frames);
  assert.deepEqual(log.sent, ['我插一个问题\n（你刚才的话刚开口就被打断了，当作完全没说：“发好了。还有一件事。最后一句”）']);
});

test('where speech broke off comes from the word times, across sentences', async (t) => {
  // Every character takes 1 s: the first sentence is 4 s.
  const timed = (text) => [{ text, words: [...text].map((word, index) => ({ word, endTime: index + 1 })) }];
  const { it, log, hear } = voice(t, { seconds: 4, timed });
  await it.say('发好了。还有一件事。', 2_000);
  await sleep(5_500);
  hear('final', '等一下先说别的');
  await sleep(700);
  const [, heard, rest] = /听到的是“(.*)”，没念出来的是“(.*)”/.exec(log.sent[0]);
  assert.equal(heard + rest, '发好了。还有一件事。');
  assert.equal(heard, '发好了。还');
});

test('cut off within three seconds, a reply counts as not said at all', async (t) => {
  const timed = (text) => [{ text, words: [...text].map((word, index) => ({ word, endTime: (index + 1) / 2 })) }];
  for (const [ms, note] of [[2_600, /当作完全没说：“一二三四五六七八九十”/], [3_300, /听到的是“一二三四五六”，没念出来的是“七八九十”/]]) {
    const { it, log, hear } = voice(t, { seconds: 5, timed });
    await it.say('一二三四五六七八九十', 2_000);
    await sleep(ms);
    hear('final', '等一下先说别的');
    await sleep(700);
    assert.match(log.sent[0], note);
  }
});

test('an interruption after the last word is not reported', async (t) => {
  const timed = (text) => [{ text, words: [{ word: text, endTime: 0.1 }] }];
  const { it, log, hear } = voice(t, { seconds: 1, timed });
  await it.say('发好了', 2_000);
  await sleep(300);
  hear('final', '那下一个问题');
  await sleep(700);
  assert.deepEqual([log.sent, log.clears], [['那下一个问题'], 1]);
});

test('a sentence splits at a time by its words as read out', () => {
  const timed = [{ text: '用 OpenViking 零点五 吧. ', words: [['用', 0.2], ['OpenViking', 1], ['零', 1.3], ['点', 1.5], ['五', 1.7], ['吧', 1.9], ['.', 1.9]] },
    { text: '明天发版', words: [['明天', 2.4], ['发版', 2.8]] }]
    .map(({ text, words }) => ({ text, words: words.map(([word, endTime]) => ({ word, endTime })) }));
  assert.deepEqual(splitAt('', timed, 1.6), ['用 OpenViking 零点', '五 吧. 明天发版']);
  assert.deepEqual(splitAt('', timed, 2.5), ['用 OpenViking 零点五 吧. 明天', '发版']);
  assert.deepEqual(splitAt('还没有时间戳的时候', [], 0.5), ['还没', '有时间戳的时候']);
});

// 0.4 s of ones; the replies are zeros.
const FILLER = { pick: () => ({ text: '嗯，我看看啊。', pcm: Buffer.alloc(19_200, 1) }) };

test('a filler is said while the reply is synthesized, and the reply follows it', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER, slow: 300 });
  hear('final', '现在几点了');
  await sleep(650);
  const said = it.say('现在下午一点半', 2_000);
  await sleep(120);
  assert.ok(log.frames >= 2, 'heard before synthesis answers');
  await said;
  await sleep(250);
  assert.deepEqual(log.pcm, [...Array(10).fill(1), ...Array(5).fill(0)]);
  hear('final', '嗯我看看啊');
  await sleep(700);
  assert.deepEqual(log.sent, ['现在几点了'], 'its echo is not a message');
});

test('no filler when nobody waits for the reply, or for one of a few words', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER });
  await it.say('刚才那件事办好了', 2_000);
  hear('final', '你在吗');
  await it.say('在', 2_000);
  assert.ok(!log.pcm.includes(1));
});

test('no filler after words the reply does not answer: the agent has not thought about them', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER });
  hear('final', '现在几点了');
  await sleep(650);
  hear('partial', '其实我是说');
  const said = it.say('现在下午一点半', 3_000);
  await sleep(200);
  hear('final', '其实我是说明天');
  await said;
  assert.ok(log.pcm.length && !log.pcm.includes(1), 'still unfinished when the reply came');
  await sleep(900);
  const late = it.say('明天是周一', 3_000);
  await late;
  assert.ok(log.pcm.includes(1), 'their words have reached the agent since');
});

test('cut off during the filler, the reply counts as not said; without a reply it is an error', async (t) => {
  const { it, log, hear } = voice(t, { fillers: FILLER, slow: 1_000 });
  hear('final', '现在几点了');
  await sleep(650);
  const said = it.say('现在下午一点半', 3_000);
  await sleep(150);
  hear('final', '算了先说别的');
  await said;
  await sleep(700);
  assert.match(log.sent.at(-1), /^算了先说别的\n（.*当作完全没说：“现在下午一点半”）$/);
  assert.equal(log.clears, 1);
  const broken = voice(t, { fillers: FILLER, fails: true });
  broken.hear('final', '现在几点了');
  await assert.rejects(broken.it.say('现在下午一点半', 3_000), { code: 'not_sent', message: /no voice/ });
});

// A voice at 120 Hz, unless the text or the tone says otherwise.
const hum = (hz, seconds = 0.6) => Buffer.from(Int16Array.from({ length: seconds * 24_000 }, (_, i) => 8_000 * Math.sin((2 * Math.PI * hz * i) / 24_000)).buffer);
function library(t, { hz = () => 120, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fillers-')), ...options } = {}) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const made = [];
  const fillers = new Fillers({ speech: {}, logger, dir, seeds: [['嗯', '平和'], ['啊', '平和'], ['好，没问题。', '轻快']],
    async* synthesizer(text, { speaker, tone }) {
      if (tone) made.push(speaker + text);
      yield hum(tone ? hz(text) : 120);
    }, ...options });
  return { fillers, made, dir };
}

test('openers are made once per voice, kept on disk, and made again when the way to make them changes', async (t) => {
  const { fillers, made, dir } = library(t);
  await fillers.load('a');
  await fillers.load('a');
  assert.deepEqual(made, ['a嗯', 'a啊', 'a好，没问题。']);
  const again = library(t, { dir });
  assert.equal(again.fillers.pick('a', '好没问题', '轻快').text, '好，没问题。');
  assert.deepEqual(again.made, [], 'not made again after a restart');
  const file = path.join(dir, 'a', 'index.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), making: undefined }));
  const dropped = [];
  const later = library(t, { dir, hz: (text) => (text === '啊' ? 240 : 120), records: { put: async () => {}, drop: async (_, id) => dropped.push(id) } });
  assert.equal(later.fillers.pick('a', '好没问题', '轻快'), null, 'not the old recording');
  await sleep(200);
  assert.ok(later.fillers.pick('a', '好没问题', '轻快'));
  assert.equal(dropped.length, 1, 'the one that came out wrong is gone');
});

test('only the very opener asked for is said; a new one is there the next time', async (t) => {
  const { fillers, made } = library(t);
  await fillers.load('a');
  assert.equal(fillers.pick('a'), null, 'none asked for');
  assert.equal(fillers.pick('a', '好的，没问题。', '轻快'), null, 'a close one does not stand in');
  assert.equal(fillers.pick('a', '好，没问题。', '抱歉'), null, 'nor one in another tone');
  await sleep(150);
  assert.deepEqual(made.slice(3), ['a好的，没问题。', 'a好，没问题。']);
  assert.equal(fillers.pick('a', '好的没问题', '轻快').text, '好的，没问题。');
  fillers.pick('a', '这一句实在是太长了不能算是开头的话', '平和');
  fillers.pick('a', '哈', '没有这种语气');
  await sleep(50);
  assert.equal(made.length, 5, 'neither is an opener');
});

test('a voice that can follow on says an opener right after a sentence, in a session of its own', async (t) => {
  const calls = [];
  const { fillers } = library(t, { seeds: [['嗯', '平和']], async* synthesizer(text, { session }) { calls.push([text, session]); yield hum(120); } });
  await fillers.load('x_v3_y');
  const [, [before, session], opener] = calls;
  assert.ok(session && before.length > 12);
  assert.deepEqual(opener, ['嗯', session]);
  calls.length = 0;
  await fillers.load('x_v2_y');
  assert.deepEqual(calls.map(([, id]) => id), [undefined, undefined]);
});

test('the least used openers make room, and OpenViking follows', async (t) => {
  const log = [];
  const records = { put: async (_, clip) => log.push(`+${clip.text}`), drop: async (_, id) => log.push(`-${id}`) };
  const { fillers, dir } = library(t, { keep: 4, records });
  await fillers.load('a');
  const { id: unused } = JSON.parse(fs.readFileSync(path.join(dir, 'a', 'index.json'), 'utf8')).clips[0];
  fillers.pick('a', '好没问题', '轻快');
  await sleep(5);
  for (const text of ['明白', '记下了']) { fillers.pick('a', text, '轻快'); await sleep(120); }
  assert.deepEqual(log, ['+嗯', '+啊', '+好，没问题。', '+明白', '+记下了', `-${unused}`]);
  assert.equal(fs.readdirSync(path.join(dir, 'a')).filter((name) => name.endsWith('.pcm')).length, 4);
});

test('of several takes, the one closest to the pitch of the voice is kept', async (t) => {
  assert.ok(Math.abs(pitch(hum(120)) - 120) < 3 && Math.abs(pitch(hum(220)) - 220) < 6);
  assert.equal(pitch(Buffer.alloc(48_000)), 0);
  const takes = [240, 125, 200];
  const { fillers, made } = library(t, { seeds: [['嗯', '平和']], hz: () => takes.shift() });
  await fillers.load('a');
  assert.equal(made.length, 2, 'the second is close enough');
  assert.ok(Math.abs(pitch(fillers.pick('a', '嗯').pcm) - 125) < 4);
  const off = library(t, { seeds: [['嗯', '平和']], hz: () => 240 });
  await off.fillers.load('a');
  assert.equal(off.made.length, 3);
  assert.equal(off.fillers.pick('a', '嗯'), null, 'none is close: rather no opener');
});

test('an opener is recorded in OpenViking with its tone and where its sound is', async () => {
  const calls = [];
  const records = new FillerRecords({ json: async (route, body) => { calls.push([route, body]); return {}; }, delete: async (route) => { throw Object.assign(new Error(route), { httpStatus: 404 }); } });
  await records.put('v', { id: 'abc', text: '嗯，我想想。', tone: '思考', madeAt: 0 }, '/data/abc.pcm');
  assert.equal(calls[0][1].uri, 'viking://~/resources/meeting-fillers/v/abc.md');
  assert.match(calls[0][1].content, /嗯，我想想。[\s\S]*思考（边想边说[\s\S]*\/data\/abc\.pcm/);
  await records.drop('v', 'abc');
});

test('a tone directs a 3.0 voice, in words or with a tag for a sound', async () => {
  const bodies = [];
  const fetchImpl = async (_, { body }) => { bodies.push(JSON.parse(body)); return new Response(''); };
  const run = async (speaker, tone) => { for await (const _ of synthesize('好', { apiKey: 'k', speaker, tone, fetchImpl })); };
  await run('a_v3_b', { instruction: '轻快', tag: 'chuckles' });
  await run('a_v3_b', { instruction: '轻快' });
  await run('a_v3_b');
  for await (const _ of synthesize('好', { apiKey: 'k', speaker: 'a_v3_b', session: 's', fetchImpl }));
  assert.equal(bodies.pop().session_id, 's');
  assert.deepEqual(bodies.map((b) => [b.text, b.voice_settings?.instructions, b.enable_inline_tag]),
    [['[chuckles]好', ['轻快'], true], ['好', ['轻快'], false], ['好', undefined, false]]);
});

test('a filler is as loud as a reply and ends in a pause', () => {
  const tone = (level) => Buffer.from(Int16Array.from({ length: 2_400 }, (_, index) => (index % 2 ? level : -level)).buffer);
  const silence = Buffer.alloc(48_000);
  for (const level of [1_200, 4_800]) {
    const pcm = shape(Buffer.concat([silence, tone(level), silence]));
    assert.equal(pcm.length, 960 + 4_800 + 19_200);
    assert.equal(Math.abs(pcm.readInt16LE(2_000)), 2_400);
    assert.ok(pcm.subarray(-19_200).every((byte) => byte === 0));
  }
  assert.equal(shape(Buffer.alloc(100)).length, 0);
});

test('its own voice from a loudspeaker is not a message', async (t) => {
  const { it, log, hear } = voice(t, { seconds: 1 });
  await it.say('下周三发版，小王负责。', 2_000);
  hear('final', '下周三发版小王付责');
  await sleep(700);
  assert.deepEqual([log.sent, log.clears], [[], 0]);
});

test('what nobody could hear is an error', async (t) => {
  const { it, log, hear } = voice(t);
  hear('partial', '一直在说');
  const talking = setInterval(() => hear('partial', `一直在说${Math.random()}`), 50);
  t.after(() => clearInterval(talking));
  await assert.rejects(it.say('结果', 300), { code: 'not_sent', message: /no gap/ });
  clearInterval(talking);
  it.setSpeakable(false, 'no_permission');
  it.lastVoice = -Infinity;
  await assert.rejects(it.say('结果', 300), { code: 'not_sent', message: /does not let agents speak/ });
  assert.equal(log.frames, 0);
});

test('meeting audio reaches the recognizer at 16 kHz, across uneven chunks', (t) => {
  const { it, log } = voice(t);
  const pcm = Buffer.alloc(12);
  [100, 200, 400, -100, -200, -400].forEach((sample, index) => pcm.writeInt16LE(sample, index * 2));
  it.hear(pcm.subarray(0, 7));
  it.hear(pcm.subarray(7));
  const heard = Buffer.concat(log.fed);
  assert.deepEqual([0, 2, 4, 6].map((at) => heard.readInt16LE(at)), [100, 300, -100, -300]);
});

test('text helpers', () => {
  assert.deepEqual(splitSentences('用 seed-2.0，快 3.5 倍。好吗？\n'), ['用 seed-2.0，快 3.5 倍。', '好吗？']);
  assert.equal(speakable('看[文档](https://a.b/c) `x` https://a.b 🎉'), '看文档 x 链接');
  assert.equal(overlap('下周三发版', '好的下周三发版吧'), 5);
  assert.equal(overlap('我想问个别的', '下周三发版'), 0);
  assert.equal(spokenLength('用 OpenViking 0.5 吧'), 5);
});

class FakeSocket extends EventTarget {
  readyState = 1;
  sent = [];
  constructor(url) { super(); FakeSocket.last = this; this.url = url; queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
  send(data) {
    const frame = decode(data);
    const event = decode(frame[8]);
    this.sent.push({ frame, event, type: event[1].toString() });
    if (this.sent.length === 1) this.receive([[1, 'session.created'], [3, 7_000_000_000_000_000_001n]]);
  }
  receive(fields, frameType = 0) {
    this.dispatchEvent(new MessageEvent('message', { data: new Uint8Array(encode([[8, encode(fields)], [12, frameType]])).buffer }));
  }
  close() { if (this.readyState === 1) { this.readyState = 3; this.dispatchEvent(new Event('close')); } }
}

test('meeting audio: session, both directions, permission, and being replaced', async () => {
  const heard = [];
  const states = [];
  const audio = new MeetingAudio({ WebSocketImpl: FakeSocket, onAudio: (pcm) => heard.push(pcm.toString()),
    onSpeakable: (...state) => states.push(state) });
  await audio.connect('wss://meeting');
  const socket = FakeSocket.last;
  socket.receive([[1, 'audio.downstream.delta'], [20, encode([[6, 'ping']])]], 1);
  socket.receive([[1, 'audio.downstream.delta'], [20, encode([[6, 'pcm']])]]);
  socket.receive([[1, 'session.upstream_state.changed'], [31, encode([[2, 1]])]]);
  audio.play(Buffer.from('voice'));
  audio.clear();
  const [create, play, clear] = socket.sent;
  assert.deepEqual([create.type, play.type, clear.type], ['session.create', 'audio.upstream.append', 'audio.upstream.clear']);
  assert.equal(play.event[3], 7_000_000_000_000_000_001n);
  assert.equal(decode(play.event[11])[1].toString(), 'voice');
  assert.ok(play.frame[11] && play.frame[2] === 0n, 'empty required fields are on the wire');
  socket.receive([[1, 'session.upstream_state.changed'], [31, encode([[2, 0], [3, 'no_permission']])]]);
  socket.receive([[1, 'error'], [90, encode([[2, 4500], [3, 'taken over']])]]);
  assert.deepEqual(await audio.closed, { reason: 'error 4500: taken over', replaced: true });
  assert.deepEqual(heard, ['pcm']);
  assert.deepEqual(states.slice(0, 2), [[true, ''], [false, 'no_permission']]);
});

test('speech frames', async () => {
  const frame = (type, words, body) => {
    const payload = gzipSync(JSON.stringify(body));
    const head = Buffer.alloc(4 + 4 * words + 4);
    head.set([0x11, (type << 4) | (type === 9 ? 1 : 0), 0x11]);
    head.writeUInt32BE(1234, 4);
    head.writeUInt32BE(payload.length, 4 + 4 * words);
    return Buffer.concat([head, payload]);
  };
  assert.deepEqual(parseAsrFrame(frame(9, 1, { result: { text: '好' } })), { result: { text: '好' } });
  assert.match(parseAsrFrame(frame(15, 1, { error: 'no quota' })).error, /1234.*no quota/);
  const calls = [];
  const lines = [['{"code":45000292,"message":"busy"}\n'], ['{"code":0,"da', 'ta":"cGNt"}\n{"code":20000000}']];
  const fetchImpl = async (url, options) => { calls.push(options); return new Response(ReadableStream.from(lines.shift().map((line) => Buffer.from(line)))); };
  const pcm = [];
  for await (const chunk of synthesize('好', { apiKey: 'k', speaker: 'zh_male_liufei_uranus_bigtts', fetchImpl })) pcm.push(chunk.toString());
  assert.deepEqual([pcm, calls.length], [['pcm'], 2]);
});

test('a 3.0 voice, the default, is synthesized through the 3.0 API', async () => {
  const urls = [];
  const replies = [[429, 'busy'], [200, '{"event":"ready"}\n{"event":"audio","audio":"cGNt"}\n{"event":"alignment","text":"好","words":[{"word":"好","endTime":0.2}]}\n{"event":"final","is_final":true}\n'], [200, '{"event":"error","error":{"code":"x","message":"bad voice"}}\n']];
  const fetchImpl = async (url) => { urls.push(url); const [status, body] = replies.shift(); return new Response(body, { status }); };
  const pcm = [];
  let words;
  for await (const chunk of synthesize('好', { apiKey: 'k', fetchImpl, onWords: (parts) => { words = parts; } })) pcm.push(chunk.toString());
  assert.deepEqual([pcm, urls.length, words], [['pcm'], 2, [{ event: 'alignment', text: '好', words: [{ word: '好', endTime: 0.2 }] }]]);
  assert.match(urls[1], /text-to-speech\/multi_male_yangguangqingnian_v3_uranus_bigtts\/streaming$/);
  await assert.rejects(synthesize('好', { apiKey: 'k', fetchImpl }).next(), /bad voice/);
});

const OWNER = { id: 'ou_owner', user_type: 1, status: 2 };
const GUEST = { id: 'ou_guest', user_type: 1, status: 2, is_external: true };
const BOT = { id: 'ou_bot', user_type: 10, status: 2 };

async function meeting(t) {
  const world = { meetings: [{ meeting_id: 'm1' }], people: [OWNER, BOT], events: [], said: [], counts: 0 };
  const lark = {
    profile: 'p',
    preflight: async () => ({ version: '1', owner: { id: 'ou_owner', target: { user_id: 'ou_owner' } } }),
    async runJson(args) {
      if (args.includes('+meeting-list-active')) return { data: { meetings: world.meetings } };
      if (args.includes('get')) { world.counts += 1; await world.slow; return { data: { meeting: { participants: world.people } } }; }
      return { data: { url: 'wss://meeting' } };
    },
  };
  const client = new LarkMeetingClient({ agentName: 'Fern', dataDir: os.tmpdir(), meetingVoice: { apiKey: 'k', speaker: 'v', aliases: ['Burn'] } }, null, logger, {
    lark,
    createVoice: (options) => { Object.assign(world, options); return { hear() {}, setSpeakable() {}, close() {}, say: async (text) => world.said.push(text) }; },
    createAudio: () => { const end = Promise.withResolvers(); return { connect: async () => {}, closed: end.promise, close: () => end.resolve({ reason: 'closed' }) }; },
    createFillers: ({ speech }) => ({ load: async (speaker) => { world.prepared = [speech.apiKey, speaker]; } }),
  });
  world.client = client;
  world.hear = async (text) => { world.onVoice(); await sleep(10); world.onText(text); return world.events.at(-1); };
  world.send = (chat, text = '发了') => client.sendMessage({ chat_id: chat, content: { type: 'markdown', text } });
  await client.preflight();
  client.startSubscription((line) => world.events.push(JSON.parse(line)));
  await sleep(20);
  t.after(() => client.stop());
  return world;
}

test('speech is the owner\'s only while the owner is alone in the meeting', async (t) => {
  const world = await meeting(t);
  const alone = await world.hear('/new 发消息给小王');
  assert.deepEqual([alone.actor.id, alone.conversation.type, alone.content.text], ['ou_owner', 'p2p', 'new 发消息给小王']);
  world.people = [OWNER, GUEST, BOT];
  const room = await world.hear('Burn，发消息给小王');
  assert.notEqual(room.actor.id, 'ou_owner');
  assert.deepEqual([room.conversation.type, room.conversation.external, room.data], ['group', true, { addressed: true }]);
  assert.deepEqual((await world.hear('burning 的事')).data, {});
  world.people = [OWNER, BOT]; // the guest left this very second
  assert.equal((await world.hear('发消息给小王')).conversation.type, 'group');
  const unknown = new Room('ou_owner');
  unknown.update([]);
  assert.equal(unknown.private, false);
});

test('a message does not wait for the headcount; the last one says whose it is', async (t) => {
  const world = await meeting(t);
  const { promise, resolve } = Promise.withResolvers();
  world.slow = promise;
  world.people = [OWNER, GUEST, BOT];
  assert.equal((await world.hear('在吗')).conversation.type, 'p2p');
  resolve();
  await sleep(10);
  assert.equal((await world.hear('在吗')).conversation.type, 'group');
});

test('a message to the meeting is spoken without a headcount, unless it is long or late', async (t) => {
  const world = await meeting(t);
  assert.deepEqual(world.prepared, ['k', 'v'], 'the fillers of the configured voice are made at the start');
  assert.match((await world.send('m1:owner')).message_id, /^m1:owner:said:/);
  await assert.rejects(world.send('m1:owner', '这是一句很长的话。'.repeat(20)), { code: 'not_sent', message: /too long/ });
  world.people = [OWNER, GUEST];
  const counts = world.counts;
  await world.send('m1:owner', '有人来了也说');
  assert.equal(world.counts, counts);
  await world.client.replyMessage({ message_id: 'm1:room:123', content: { text: '大家好' } });
  await assert.rejects(world.send('m2:room'), { code: 'not_sent', message: /over/ });
  await assert.rejects(world.send('owner'), { code: 'not_sent' });
  assert.deepEqual(world.said, ['发了', '有人来了也说', '大家好']);
});

test('the audio is let go when the meeting is no longer shared with the owner', async (t) => {
  const world = await meeting(t);
  world.meetings = [];
  for (let polls = 0; polls < 2; polls += 1) { clearTimeout(world.client.timer); await world.client.poll(); }
  assert.equal(world.client.calls.size, 0);
});

test('meetingVoice adds the Connector, its key and its rules; without it there is none of them', () => {
  const on = { connectors: ['lark'], profile: 'p', agentName: 'Fern', larkOwnerOpenId: 'ou_owner', meetingVoice: { apiKey: 'k' } };
  assert.deepEqual(connectorInstances(on).map(({ id }) => id), ['lark', 'lark-meeting']);
  assert.deepEqual(connectorInstances({ connectors: ['lark'] }).map(({ id }) => id), ['lark']);
  const child = childConfig(on, { id: 'lark-meeting', type: 'lark-meeting' });
  assert.deepEqual([child.meetingVoice.apiKey, child.larkOwnerOpenId, child.agentName], ['k', 'ou_owner', 'Fern']);
  assert.equal(childConfig(on, { id: 'lark', type: 'lark' }).meetingVoice, null);
  assert.match(assembleConversationPolicy(on), /source=lark-meeting/);
  assert.doesNotMatch(assembleConversationPolicy({ connectors: ['lark'] }), /lark-meeting/);
});
