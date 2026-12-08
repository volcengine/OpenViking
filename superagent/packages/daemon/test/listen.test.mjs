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

function setup(t, { listen = {}, database = ':memory:', owner = null, options = {} } = {}) {
  let closed = false;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-'));
  const file = path.join(directory, 'listen.json');
  fs.writeFileSync(file, JSON.stringify(listen));
  const store = new Store(database, logger);
  const time = fakeTime();
  const delivered = [];
  let harness;
  const gate = new Listen({
    file: new ListenFile({ file }),
    store,
    agentName: 'Vika',
    mentionsOwner: (event) => event.mentions.some((mention) => mention.id === OWNER),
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
  return { store, harness, gate, time, delivered, receive, listenOf, close };
}

const msgs = (items) => items.map((item) => item.text.match(/msg=(\S+)/)[1]);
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
    assert.match(delivered[0].text, /\[daemon context msg=om_kw[^\n]*\n- [^\n]* 早/);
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
    const recall = { forEvent: async () => { if (first) { first = false; await blocked; } return ''; } };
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
      options: { isStopping: () => stopping, recall: { forEvent: async () => { stopping = true; return ''; } } },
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
});
