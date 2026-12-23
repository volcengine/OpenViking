// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Store } from '../src/store.mjs';
import { Harness } from '../src/harness.mjs';
import { ListenFile } from '../src/listen-config.mjs';
import { Listen, SETTLE_MS, isGated, listenVerdict } from '../src/listen.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { chatEvent } from './event-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const config = { maxEventBytes: 100_000, maxEventAgeMs: 60_000, ignoredSenderIds: new Set() };
const BOT = 'ou_bot12345678';
const OWNER = 'ou_owner1234567';

const group = (fields = {}) => chatEvent({ chatType: 'group', chatId: 'oc_group', ...fields });

describe('listen verdict', () => {
  const line = (fields = {}, data = {}) => ({ ...group(fields), data });
  const verdict = (event, facts = {}) => listenVerdict(event, { level: 'mention', names: ['Vika'], keywords: ['OpenViking'], ...facts });

  it('gates only group chat messages', () => {
    assert.equal(isGated(group()), true);
    assert.equal(isGated(chatEvent({ chatType: 'p2p' })), false);
    assert.equal(isGated(chatEvent({ chatType: 'doc_comment' })), false);
    assert.equal(isGated({ ...group(), kind: 'meeting.started' }), false);
    assert.equal(isGated({ ...group(), chatId: null }), false);
  });

  it('accepts the Connector facts only as booleans', () => {
    for (const key of ['addressed', 'context_only']) {
      assert.equal(normalizeEvent({ ...group().envelope, data: { [key]: true } }).data[key], true);
      assert.throws(() => normalizeEvent({ ...group().envelope, data: { [key]: 'yes' } }), new RegExp(`data.${key} must be a boolean`));
    }
  });

  it('holds a context-only line at any level, before anything else', () => {
    assert.deepEqual(verdict(line({ content: 'Vika?' }, { context_only: true }), { level: 'all', mention: 'me', inherited: null }),
      { listen: 'held', reasons: ['context_only'] });
  });

  it('lets a recall or an edit share the fate of the line it acts on, unless the edit now addresses the agent', () => {
    for (const inherited of [null, 'pending', 'held']) {
      assert.deepEqual(verdict(line(), { level: 'all', inherited }), { listen: inherited, reasons: ['inherit'] });
    }
    assert.deepEqual(verdict(line(), { inherited: 'held', mention: 'me' }), { listen: null, reasons: ['mention'] });
  });

  it('wakes now for a line that is plainly for the agent, naming every reason', () => {
    assert.deepEqual(verdict(line(), { mention: 'me' }), { listen: null, reasons: ['mention'] });
    assert.deepEqual(verdict(line(), { mention: 'mixed' }), { listen: null, reasons: ['mention'] });
    assert.deepEqual(verdict(line(), { replyTo: { kind: 'me' } }), { listen: null, reasons: ['reply'] });
    assert.deepEqual(verdict(line({ content: '问Vika一下' })), { listen: null, reasons: ['name'] });
    assert.deepEqual(verdict(line({}, { addressed: true })), { listen: null, reasons: ['addressed'] });
    assert.deepEqual(verdict(line({ content: 'vika 看下' }, { addressed: true }), { replyTo: { kind: 'me' } }),
      { listen: null, reasons: ['reply', 'name', 'addressed'] });
    // The name inside an @mention tag is the mention's business, not a call by name.
    const tagged = line({ content: '@_user_1 看下', mentions: [{ key: '@_user_1', id: 'ou_x', name: 'Vika' }] });
    assert.deepEqual(verdict(tagged, { mention: 'other' }), { listen: 'held', reasons: ['no_signal'] });
  });

  it('waits for a quiet chat on another signal', () => {
    const yes = () => true;
    assert.deepEqual(verdict(line(), { stickyPerson: yes }), { listen: 'pending', reasons: ['sticky_person'] });
    assert.deepEqual(verdict(line(), { stickyThread: yes }), { listen: 'pending', reasons: ['sticky_thread'] });
    assert.deepEqual(verdict(line({ content: 'openviking 挂了' })), { listen: 'pending', reasons: ['keyword'] });
    assert.deepEqual(verdict(line(), { ownerMention: true }), { listen: 'pending', reasons: ['owner_mention'] });
  });

  it('drops stickiness for a line that calls someone else, and never looks it up', () => {
    const never = () => assert.fail('a line for someone else needs no sticky lookup');
    assert.deepEqual(verdict(line(), { mention: 'other', stickyPerson: never, stickyThread: never }),
      { listen: 'held', reasons: ['no_signal'] });
    assert.deepEqual(verdict(line(), { replyTo: { kind: 'user' }, stickyPerson: never, stickyThread: never }),
      { listen: 'held', reasons: ['no_signal'] });
    // A keyword or an @mention of the owner still counts there.
    assert.deepEqual(verdict(line(), { mention: 'other', ownerMention: true }), { listen: 'pending', reasons: ['owner_mention'] });
  });

  it('cools down only a keyword that stands alone', () => {
    const keyword = line({ content: 'OpenViking 发版了' });
    assert.deepEqual(verdict(keyword, { cooled: true }), { listen: 'held', reasons: ['keyword_cooldown'] });
    assert.deepEqual(verdict(keyword, { cooled: true, level: 'all' }), { listen: 'pending', reasons: ['keyword_cooldown', 'level_all'] });
    assert.deepEqual(verdict(keyword, { cooled: true, stickyPerson: () => true }),
      { listen: 'pending', reasons: ['sticky_person', 'keyword'] });
  });

  it('makes a line with no signal a judge candidate at smart, and a keyword-only line during its cooldown', () => {
    assert.deepEqual(verdict(line(), { level: 'smart' }), { listen: 'judge', reasons: ['judge'] });
    assert.deepEqual(verdict(line(), { level: 'smart', cooled: true }), { listen: 'judge', reasons: ['judge'] });
    assert.deepEqual(verdict(line({ content: 'OpenViking 发版了' }), { level: 'smart', cooled: true }),
      { listen: 'judge', reasons: ['keyword_cooldown', 'judge'] });
    assert.deepEqual(verdict(line({ content: 'OpenViking 发版了' }), { level: 'smart' }), { listen: 'pending', reasons: ['keyword'] });
    assert.deepEqual(verdict(line(), { level: 'smart', mention: 'me' }), { listen: null, reasons: ['mention'] });
  });

  it('waits at level all and holds at mention when nothing else speaks for the line', () => {
    assert.deepEqual(verdict(line(), { level: 'all' }), { listen: 'pending', reasons: ['level_all'] });
    assert.deepEqual(verdict(line()), { listen: 'held', reasons: ['no_signal'] });
  });
});

// A clock and timers the release gate runs on, advanced by hand.
function fakeTime() {
  const timers = new Map();
  let now = 0;
  let id = 0;
  return {
    now: () => now,
    setTimer: (fn, ms) => { id += 1; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimer: (timer) => timers.delete(timer),
    advance(ms) {
      now += ms;
      for (const [timer, { fn, at }] of [...timers]) {
        if (at <= now && timers.delete(timer)) fn();
      }
    },
  };
}

function setup(t, { listen = {}, database = ':memory:', owner = null, options = {}, judge = null } = {}) {
  let closed = false;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-'));
  const file = path.join(directory, 'listen.json');
  fs.writeFileSync(file, JSON.stringify(listen));
  const store = new Store(database, logger);
  const time = fakeTime();
  const delivered = [];
  const activities = [];
  const notices = [];
  let harness;
  const listenFile = new ListenFile({ file, judge: Boolean(judge) });
  const mentionsOwner = (event) => event.mentions.some((mention) => mention.id === OWNER);
  const gate = new Listen({
    file: listenFile,
    now: time.now,
    judge: judge && { threshold: 0.5, api: 'systemone', model: 'lite', ...judge },
    profile: (event) => ({ name: 'Vika', chat: event.chatId }),
    isOwner: (event) => event.senderId === owner,
    tellOwner: (key, text) => notices.push({ key, text }),
    recordActivity: (kind, fields) => activities.push({ kind, ...fields }),
    store,
    agentName: 'Vika',
    mentionsOwner,
    release: (scope) => harness.release(scope),
    gate: { now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer },
  });
  harness = new Harness({
    config, store, logger, recordActivity() {},
    runtime: { snapshot: () => ({ session: { connected: true }, work: { turnInProgress: false } }), submit: () => assert.fail('the inbox takes every input') },
    inbox: { usable: () => true, add: (item) => delivered.push(item), stop() {}, onAvailable() {} },
    onSlashCommand: () => {},
    isOwner: (event) => event.senderId === owner,
    mentionTarget: (event) => (event.mentions.length ? (event.mentions.some((m) => m.id === BOT) ? 'me' : 'other') : null),
    replyForOwner: (event) => Boolean(event.chatId && listenFile.replyForOwner(event.chatId) && mentionsOwner(event)),
    listen: gate,
    ...options,
  });
  const close = () => {
    if (closed) return;
    closed = true;
    harness.stop();
    store.close();
  };
  t.after(() => { close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const receive = async (event) => {
    harness.handleConnectorEvent(event.envelope);
    await harness.ingressBarrier;
  };
  const listenOf = (messageId) => store.eventByMessageId(messageId, 'lark').listen;
  return { store, harness, gate, time, delivered, receive, listenOf, close, activities, notices };
}

const msgs = (items) => items.map((item) => item.text.match(/message_id=(\S+)/)[1]);
const contextBlocks = (items) => items.filter((item) => item.text.includes('[daemon context')).length;

describe('listen gate in the harness', () => {
  it('stores a held line as context only: no input, journaled, never fencing a reply', async (t) => {
    const { store, delivered, receive, listenOf, time } = setup(t, { listen: { '*': 'mention' } });
    await receive(group({ messageId: 'om_asked', content: '@_user_1 看下', mentions: [{ key: '@_user_1', id: BOT, name: 'Vika' }] }));
    assert.deepEqual(msgs(delivered), ['om_asked']);
    await receive(group({ messageId: 'om_chatter', content: '午饭吃啥' }));
    time.advance(60_000);
    await Promise.resolve();
    assert.deepEqual(msgs(delivered), ['om_asked']);
    assert.equal(listenOf('om_chatter'), 'held');
    const asked = store.eventByMessageId('om_asked', 'lark');
    assert.equal(store.newerAcceptedSeq(asked.scope_key, asked.seq), null, 'a held line never makes a reply stale');
    const activity = store.db.prepare("SELECT detail_json FROM activities WHERE kind = 'message.received' ORDER BY id DESC LIMIT 1").get();
    assert.deepEqual(JSON.parse(activity.detail_json), { ...JSON.parse(activity.detail_json), listen: 'held', level: 'mention', reasons: ['no_signal'] });
  });

  it('releases a quiet chat\'s waiting lines together, in seq order, with one context block', async (t) => {
    const { delivered, receive, listenOf, time, store, harness } = setup(t, { listen: { '*': 'all' } });
    await receive(group({ messageId: 'om_a', content: '第一条' }));
    time.advance(SETTLE_MS - 1);
    await receive(group({ messageId: 'om_b', content: '第二条' }));
    assert.equal(listenOf('om_a'), 'pending');
    const pending = store.eventByMessageId('om_b', 'lark');
    assert.equal(store.newerAcceptedSeq(pending.scope_key, 0), null, 'a pending line is not yet fencing');
    time.advance(SETTLE_MS - 1);
    await harness.ingressBarrier;
    assert.equal(delivered.length, 0, 'the chat is not quiet yet');
    time.advance(1);
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_a', 'om_b']);
    assert.equal(listenOf('om_a'), null);
    assert.equal(listenOf('om_b'), null);
    assert.equal(contextBlocks(delivered), 0, 'nothing came before them');
  });

  it('lets a wake-now line take its scope\'s waiting lines along, first line carrying the context', async (t) => {
    const { delivered, receive, listenOf, harness } = setup(t, { listen: { '*': 'mention', keywords: ['发版'] } });
    await receive(group({ messageId: 'om_held', content: '早' }));
    await receive(group({ messageId: 'om_kw', content: '今天发版吗' }));
    assert.equal(listenOf('om_kw'), 'pending');
    await receive(group({ messageId: 'om_me', content: 'Vika 你怎么看' }));
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_kw', 'om_me']);
    assert.match(delivered[0].text, /\[daemon context message_id=om_kw[^\n]*\n- [^\n]* 早/);
    assert.equal(contextBlocks(delivered), 1);
    assert.equal(listenOf('om_kw'), null);
    assert.equal(listenOf('om_held'), 'held');
  });

  it('cools down a keyword that woke the chat on its own after that release', async (t) => {
    const { delivered, receive, listenOf, time, harness } = setup(t, { listen: { keywords: ['发版'], '*': 'mention' } });
    await receive(group({ messageId: 'om_kw1', content: '发版了吗' }));
    await receive(group({ messageId: 'om_kw2', content: '发版几点' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_kw1', 'om_kw2'], 'a line before the release joins its batch');
    await receive(group({ messageId: 'om_kw3', content: '发版推迟了' }));
    assert.equal(listenOf('om_kw3'), 'held');
    await receive(group({ messageId: 'om_owner', content: '@_user_1 看下', mentions: [{ key: '@_user_1', id: OWNER, name: 'Boss' }] }));
    assert.equal(listenOf('om_owner'), 'pending', 'an @mention of the owner is never cooled down');
  });

  it('holds a recall or an edit with the line it acts on, until an edit addresses the agent', async (t) => {
    const { store, receive, listenOf, delivered } = setup(t, { listen: { '*': 'mention' } });
    await receive(group({ messageId: 'om_chat', content: '随便聊聊' }));
    await receive(group({ messageId: 'om_chat', eventId: 'recall:1', kind: 'message.recalled', messageType: 'recall', parentId: 'om_chat', content: '[recalled a message]' }));
    assert.equal(store.eventByMessageId('om_chat', 'lark').listen, 'held');
    await receive(group({ messageId: 'om_chat', eventId: 'edit:1', kind: 'message.edited', content: '随便聊聊吧' }));
    assert.equal(listenOf('om_chat'), 'held');
    assert.equal(delivered.length, 0);
    await receive(group({ messageId: 'om_chat', eventId: 'edit:2', kind: 'message.edited', content: 'Vika 在吗' }));
    assert.equal(delivered.length, 1, 'an edit that now names the agent wakes it');
  });

  it('resumes the waiting lines a previous process left at start', async (t) => {
    const database = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'listen-db-')), 'state.sqlite');
    const first = setup(t, { listen: { '*': 'all' }, database });
    await first.receive(group({ messageId: 'om_left', content: '没人回' }));
    assert.equal(first.listenOf('om_left'), 'pending');
    first.close();
    const second = setup(t, { listen: { '*': 'all' }, database });
    second.gate.resume();
    await second.harness.ingressBarrier;
    assert.deepEqual(msgs(second.delivered), ['om_left']);
    assert.equal(second.listenOf('om_left'), null);
  });

  it('bounds a release when it fires, so a line arriving before its task runs waits for a later trigger', async (t) => {
    let unblock;
    const blocked = new Promise((resolve) => { unblock = resolve; });
    let first = true;
    const recall = { forEventResult: async () => { if (first) { first = false; await blocked; } return { recall: '', skills: '' }; } };
    const { delivered, harness } = setup(t, { listen: { '*': 'all' }, options: { recall } });
    // A direct line keeps the ingress queue busy while the group lines arrive.
    harness.handleConnectorEvent(chatEvent({ messageId: 'om_dm', chatType: 'p2p', content: 'hi' }).envelope);
    harness.handleConnectorEvent(group({ messageId: 'om_A', content: 'Vika one' }).envelope);
    harness.handleConnectorEvent(group({ messageId: 'om_B', content: 'Vika two' }).envelope);
    harness.handleConnectorEvent(group({ messageId: 'om_P', content: 'chatter' }).envelope);
    unblock();
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_dm', 'om_A', 'om_B']);
  });

  it('leaves the lines a stop interrupts pending for the next start', async (t) => {
    let stopping = false;
    const { delivered, receive, listenOf, time, harness } = setup(t, {
      listen: { '*': 'all' },
      options: { isStopping: () => stopping, recall: { forEventResult: async () => { stopping = true; return { recall: '', skills: '' }; } } },
    });
    await receive(group({ messageId: 'om_1', content: '一' }));
    await receive(group({ messageId: 'om_2', content: '二' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_1']);
    assert.equal(listenOf('om_1'), null);
    assert.equal(listenOf('om_2'), 'pending');
  });

  it('keeps ungated lines on today\'s path: a direct chat goes at once', async (t) => {
    const { delivered, receive, listenOf } = setup(t, { listen: { '*': 'mention' } });
    await receive(chatEvent({ messageId: 'om_dm', chatType: 'p2p', content: '在吗' }));
    assert.deepEqual(msgs(delivered), ['om_dm']);
    assert.equal(listenOf('om_dm'), null);
  });

  it('lets the agent\'s send end the grace so the next quiet chat releases sooner', async (t) => {
    const { delivered, receive, time, harness, gate } = setup(t, { listen: { '*': 'all' } });
    await receive(group({ messageId: 'om_1', content: '一' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    await receive(group({ messageId: 'om_2', content: '二' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_1'], 'the turn grace holds the next release');
    gate.sent(group().scopeKey);
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_1', 'om_2']);
  });

  it('marks @owner messages with reply_for_owner=1 and enables recall search only in chats with replyForOwner enabled', async (t) => {
    const recallCalls = [];
    const recall = {
      forEventResult: async (event, opts) => {
        recallCalls.push({ messageId: event.messageId, search: opts.search, skills: opts.skills });
        return { recall: '', skills: '' };
      },
    };
    const { store, delivered, receive, time, harness } = setup(t, {
      owner: OWNER,
      listen: {
        '*': 'mention',
        chats: { oc_proxy: { replyForOwner: true }, oc_quiet: { replyForOwner: false } },
      },
      options: {
        recall,
        mentionTarget: (event) => {
          if (!event.mentions.length) return null;
          const me = event.mentions.some((m) => m.id === BOT);
          const other = event.mentions.some((m) => m.id !== BOT);
          return me && other ? 'mixed' : me ? 'me' : 'other';
        },
      },
    });
    const mentionOwner = [{ key: '@_user_1', id: OWNER, name: 'Boss' }];
    // Default chat (replyForOwner off): wakes on owner_mention, but carries no reply_for_owner=1 and skips recall search.
    await receive(group({ chatId: 'oc_default', messageId: 'om_off', content: '@_user_1 接口 500 怎么查', mentions: mentionOwner }));
    // Proxy-enabled chat: wakes on owner_mention, carries reply_for_owner=1, triggers recall search, and preserves tag on redelivery.
    await receive(group({ chatId: 'oc_proxy', messageId: 'om_on', content: '@_user_1 接口 500 怎么查', mentions: mentionOwner }));
    // Owner mentioning themselves in a proxy chat never gets reply_for_owner=1.
    await receive(group({ chatId: 'oc_proxy', messageId: 'om_self', senderId: OWNER, content: '@_user_1 记一下', mentions: mentionOwner }));
    // Mentioning both bot and owner is already mention=mixed (addressed to the bot directly), not proxy-only.
    await receive(group({
      chatId: 'oc_proxy', messageId: 'om_mixed', content: '@_user_1 @_user_2 一起看',
      mentions: [...mentionOwner, { key: '@_user_2', id: BOT, name: 'Vika' }],
    }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;

    const lineOf = (id) => delivered.find((item) => item.text.includes(`message_id=${id}`))?.text ?? '';
    assert.match(lineOf('om_off'), / mention=other\] @Boss 接口 500 怎么查$/);
    assert.doesNotMatch(lineOf('om_off'), /reply_for_owner=/);
    assert.match(lineOf('om_on'), / mention=other reply_for_owner=1\] @Boss 接口 500 怎么查$/);
    assert.doesNotMatch(lineOf('om_self'), /reply_for_owner=/);
    assert.match(lineOf('om_mixed'), / mention=mixed\] /);
    assert.doesNotMatch(lineOf('om_mixed'), /reply_for_owner=/);

    assert.deepEqual(recallCalls.find((c) => c.messageId === 'om_off'), { messageId: 'om_off', search: false, skills: false });
    assert.deepEqual(recallCalls.find((c) => c.messageId === 'om_on'), { messageId: 'om_on', search: true, skills: true });

    const onRow = store.eventByMessageId('om_on', 'lark');
    const redelivered = harness.redelivery(store.inboundBySeq(onRow.seq), { seq: onRow.seq, undecided: true });
    assert.match(redelivered.item.text, / mention=other reply_for_owner=1 undecided=1\] /);
    assert.equal(redelivered.meta.replyForOwner, true);
  });
});

// A judge whose answers the test hands out one call at a time.
function scriptedJudge() {
  const calls = [];
  return {
    calls,
    ask: (question) => new Promise((resolve, reject) => { calls.push({ question, resolve, reject }); }),
  };
}

// Lets the judge's answer reach the ingress queue and settle there.
const settled = async (harness) => {
  for (let i = 0; i < 5; i += 1) await new Promise(setImmediate);
  await harness.ingressBarrier;
};

describe('listen gate with the judge', () => {
  const smart = { '*': 'smart', keywords: ['发版'] };

  it('delivers the whole batch when the judge says yes, in order, the first line carrying the context; the next quiet batch is asked again', async (t) => {
    const judge = scriptedJudge();
    const { delivered, receive, listenOf, time, harness, activities, gate, store } = setup(t, { listen: smart, judge, owner: OWNER });
    store.ingest(group({ messageId: 'om_0', content: '早' }), null, Date.now(), { listen: 'held' });
    await receive(group({ messageId: 'om_1', content: '这个 bug 谁看下' }));
    await receive(group({ messageId: 'om_2', content: '复现步骤在文档里', senderId: OWNER }));
    await receive(group({ messageId: 'om_3', content: '有人看下吗' }));
    assert.equal(listenOf('om_1'), 'judge');
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.equal(judge.calls.length, 1);
    const { question } = judge.calls[0];
    assert.deepEqual(question.profile, { name: 'Vika', chat: 'oc_group' });
    assert.deepEqual(question.context.map((m) => m.text), ['早']);
    assert.deepEqual(question.messages.map((m) => m.text), ['这个 bug 谁看下', '复现步骤在文档里', '有人看下吗']);
    assert.ok(question.messages.every((m) => Number.isFinite(m.atMs) && m.sender));
    assert.deepEqual(question.messages.map((m) => m.owner ?? false), [false, true, false], 'the owner\'s lines are marked');
    assert.equal(delivered.length, 0, 'nothing reaches the model before the answer');
    judge.calls[0].resolve({ p: 0.8, reason: 'a bug in its work' });
    await settled(harness);
    assert.deepEqual(msgs(delivered), ['om_1', 'om_2', 'om_3']);
    assert.match(delivered[0].text, /\[daemon context message_id=om_1[^\n]*\n- [^\n]* 早/);
    assert.equal(contextBlocks(delivered), 1);
    assert.doesNotMatch(delivered.map((item) => item.text).join('\n'), /0\.8|a bug in its work/, 'the verdict is never shown to the model');
    assert.deepEqual(['om_1', 'om_2', 'om_3'].map(listenOf), [null, null, null]);
    assert.deepEqual(activities.map(({ kind, status, metadata }) => [kind, status, metadata.p, metadata.threshold, metadata.reason, metadata.count]),
      [['listen.judged', 'YES', 0.8, 0.5, 'a bug in its work', 3]]);
    await receive(group({ messageId: 'om_4', content: '还有一个' }));
    assert.equal(listenOf('om_4'), 'judge', 'a judge wake starts no cooldown');
    gate.sent(group().scopeKey);
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.equal(judge.calls.length, 2, 'the next quiet batch is asked about');
    assert.deepEqual(judge.calls[1].question.context.map((m) => m.text), ['早', '这个 bug 谁看下', '复现步骤在文档里', '有人看下吗']);
  });

  it('shows the judge the last ten lines before the batch in its chat or thread, the agent\'s own marked', async (t) => {
    let question;
    const judge = { ask: async (asked) => { question = asked; return { p: 0, reason: null }; } };
    const { store, gate } = setup(t, { listen: smart, judge, owner: OWNER });
    const say = (messageId, fields = {}, listen = 'held') => store.ingest(group({ messageId, ...fields }), null, Date.now(), { listen }).inbound;
    for (let i = 0; i < 10; i += 1) say(`om_old${i}`, { content: `旧${i}` });
    say('om_routed', { content: '谁来看', senderId: OWNER }, null);
    store.reserveOutbox({ connector: 'lark', action: 'message.send', idempotencyKey: 'k1', payload: {}, summary: '我来看', caller: 'agent', chatId: 'oc_group' });
    say('om_thread', { content: '线程里', threadId: 'omt_x' });
    const ask = async (row) => { await gate.ask(row.scopeKey, [row]); return question.context; };
    const context = await ask(say('om_ask', { content: '那这个呢' }, 'judge'));
    assert.deepEqual(context.map((m) => m.text), ['旧2', '旧3', '旧4', '旧5', '旧6', '旧7', '旧8', '旧9', '谁来看', '我来看']);
    const [routed, mine] = context.slice(-2);
    assert.deepEqual([routed.owner, routed.agent], [true, undefined], 'the owner\'s line is marked');
    assert.deepEqual([mine.sender, mine.agent, mine.owner], ['Vika', true, undefined], 'and the agent\'s own');
    assert.deepEqual((await ask(say('om_ask2', { content: '这呢', threadId: 'omt_x' }, 'judge'))).map((m) => m.text), ['线程里']);
  });

  it('holds every candidate when the judge says no or fails, and wakes nothing', async (t) => {
    for (const [index, answer] of [(call) => call.resolve({ p: 0.49, reason: null }), (call) => call.reject(new Error('systemone judge: HTTP 500'))].entries()) {
      const judge = scriptedJudge();
      const { delivered, receive, listenOf, time, harness, activities } = setup(t, { listen: smart, judge });
      await receive(group({ messageId: 'om_1', content: '午饭吃啥' }));
      await receive(group({ messageId: 'om_2', content: '食堂' }));
      time.advance(SETTLE_MS);
      await harness.ingressBarrier;
      answer(judge.calls[0]);
      await settled(harness);
      assert.equal(delivered.length, 0);
      assert.equal(listenOf('om_1'), 'held');
      assert.equal(listenOf('om_2'), 'held');
      assert.deepEqual(activities.map((item) => item.status), [index ? 'FAILED' : 'NO']);
      await receive(group({ messageId: 'om_3', content: '再聊' }));
      assert.equal(listenOf('om_3'), 'judge', 'no cooldown without a wake');
    }
  });

  it('ends the turn grace after a release that only asked the judge and woke nobody', async (t) => {
    const judge = scriptedJudge();
    const { receive, time, harness } = setup(t, { listen: smart, judge });
    await receive(group({ messageId: 'om_1', content: '一' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    judge.calls[0].resolve({ p: 0.1, reason: null });
    await settled(harness);
    await receive(group({ messageId: 'om_2', content: '二' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.equal(judge.calls.length, 2, 'the next quiet batch is asked about without waiting out the grace');
  });

  it('wakes on each yes, also one that lands right after another judge wake', async (t) => {
    const judge = scriptedJudge();
    const { delivered, receive, listenOf, time, harness, gate } = setup(t, { listen: smart, judge });
    await receive(group({ messageId: 'om_1', content: '一' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    gate.sent(group().scopeKey);
    await receive(group({ messageId: 'om_2', content: '二' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.equal(judge.calls.length, 2);
    judge.calls[0].resolve({ p: 0.9, reason: null });
    await settled(harness);
    judge.calls[1].resolve({ p: 0.9, reason: null });
    await settled(harness);
    assert.deepEqual(msgs(delivered), ['om_1', 'om_2']);
    assert.equal(listenOf('om_2'), null);
  });

  it('keeps a failed settle from becoming an unhandled rejection', async (t) => {
    const judge = { ask: async () => ({ p: 0.9, reason: null }) };
    const { store, gate } = setup(t, { listen: smart, judge });
    store.ingest(group({ messageId: 'om_x' }), null, Date.now(), { listen: 'judge' });
    const rows = store.waitingListen(group().scopeKey, Number.MAX_SAFE_INTEGER);
    await assert.doesNotReject(gate.judgeBatch(group().scopeKey, rows, () => Promise.reject(new Error('delivery failed'))));
  });

  it('makes candidates context, unasked, when a wake-now line takes the scope', async (t) => {
    const judge = scriptedJudge();
    const { delivered, receive, listenOf, harness } = setup(t, { listen: smart, judge });
    await receive(group({ messageId: 'om_c', content: '有人在吗' }));
    await receive(group({ messageId: 'om_me', content: 'Vika 看下这个' }));
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_me']);
    assert.match(delivered[0].text, /\[daemon context message_id=om_me[^\n]*\n- [^\n]* 有人在吗/);
    assert.equal(listenOf('om_c'), 'held');
    assert.equal(judge.calls.length, 0);
  });

  it('makes candidates context, unasked, when the release has lines that wake the model anyway', async (t) => {
    const judge = scriptedJudge();
    const { delivered, receive, listenOf, time, harness } = setup(t, { listen: smart, judge });
    await receive(group({ messageId: 'om_c', content: '有人在吗' }));
    await receive(group({ messageId: 'om_kw', content: '今天发版吗' }));
    assert.equal(listenOf('om_kw'), 'pending');
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.deepEqual(msgs(delivered), ['om_kw']);
    assert.equal(listenOf('om_c'), 'held');
    assert.equal(judge.calls.length, 0);
  });

  it('voids a judgement still out when a wake-now line arrives in the meantime', async (t) => {
    const judge = scriptedJudge();
    const { delivered, receive, listenOf, time, harness } = setup(t, { listen: smart, judge });
    await receive(group({ messageId: 'om_c', content: '有人在吗' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.equal(judge.calls.length, 1);
    await receive(group({ messageId: 'om_me', content: 'Vika 在吗' }));
    assert.equal(listenOf('om_c'), 'held');
    judge.calls[0].resolve({ p: 1, reason: null });
    await settled(harness);
    assert.deepEqual(msgs(delivered), ['om_me'], 'the late yes wakes nothing');
    await receive(group({ messageId: 'om_next', content: '再问一个' }));
    assert.equal(listenOf('om_next'), 'judge', 'and starts no cooldown');
  });

  it('does not ask twice about candidates already out with a question', async (t) => {
    const judge = scriptedJudge();
    const { receive, time, harness, gate } = setup(t, { listen: smart, judge });
    await receive(group({ messageId: 'om_1', content: '一' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    gate.sent(group().scopeKey);
    await receive(group({ messageId: 'om_2', content: '二' }));
    time.advance(SETTLE_MS);
    await harness.ingressBarrier;
    assert.deepEqual(judge.calls.map((call) => call.question.messages.map((m) => m.text)), [['一'], ['二']]);
  });

  it('asks about the candidates a previous process left waiting at start', async (t) => {
    const database = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'listen-db-')), 'state.sqlite');
    const first = setup(t, { listen: smart, database, judge: scriptedJudge() });
    await first.receive(group({ messageId: 'om_left', content: '没人回' }));
    assert.equal(first.listenOf('om_left'), 'judge');
    first.close();
    const judge = scriptedJudge();
    const second = setup(t, { listen: smart, database, judge });
    second.gate.resume();
    await second.harness.ingressBarrier;
    assert.equal(judge.calls.length, 1);
    judge.calls[0].resolve({ p: 0.9, reason: null });
    await settled(second.harness);
    assert.deepEqual(msgs(second.delivered), ['om_left']);
  });

  it('tells the owner once when judge calls have failed for ten minutes, and again only after a success', async (t) => {
    let fail = true;
    const judge = { ask: async () => { if (fail) throw new Error('systemone judge: timed out after 10s'); return { p: 0.1, reason: null }; } };
    const { store, gate, time, notices } = setup(t, { listen: smart, judge });
    store.ingest(group({ messageId: 'om_x' }), null, Date.now(), { listen: 'judge' });
    const rows = () => store.waitingListen(group().scopeKey, Number.MAX_SAFE_INTEGER);
    const ask = async (afterMs) => { time.advance(afterMs); await gate.ask(group().scopeKey, rows()); };
    await ask(0);
    const told = () => new Set(notices.map(({ key }) => key)).size;
    await ask(5 * 60_000);
    assert.equal(told(), 0);
    assert.equal(gate.judgeStatus().error, 'systemone judge: timed out after 10s');
    await ask(5 * 60_000);
    assert.equal(told(), 1);
    assert.match(notices[0].text, /systemone · lite.*约 10 分钟.*timed out after 10s/);
    await ask(5 * 60_000);
    assert.equal(told(), 1, 'once per streak');
    fail = false;
    await ask(1_000);
    assert.deepEqual(gate.judgeStatus(), { api: 'systemone', model: 'lite', error: null });
    fail = true;
    await ask(1_000);
    await ask(10 * 60_000);
    assert.equal(told(), 2, 'a new streak is told again');
  });
});
