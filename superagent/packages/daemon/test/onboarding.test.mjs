// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DEFAULT_PROMPT_DIR } from '../src/conversation-policy.mjs';
import { ONBOARDING_QUIET_MS, ONBOARDING_SCAN_WAIT_MS, ONBOARDING_START_MS, Onboarding, onboardingApplies, scanStartLines } from '../src/onboarding.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const OWNER = 'ou_owner12345678';
const CONFIG = { channel: 'lark', scheduler: 'workers', openVikingConfigPath: '/ov.json' };

function setup(t, { config = CONFIG, history = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-'));
  const store = new Store(path.join(directory, 'state.sqlite3'), logger);
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  if (history) store.ingest(chatEvent({ messageId: 'om_before12345678', senderId: OWNER }));
  let now = Date.UTC(2026, 11, 16, 6);
  const activities = [];
  const onboarding = new Onboarding({
    store, config, clock: () => now, isOwner: (event) => event.senderId === OWNER,
    recordActivity: (kind, fields) => activities.push({ kind, ...fields }),
  });
  return { store, onboarding, activities, advance: (ms) => { now += ms; } };
}

const ownerLine = (fields = {}) => chatEvent({ messageId: 'om_owner12345678', chatId: 'oc_dm1234567890', senderId: OWNER, ...fields });

describe('onboarding', () => {
  it('applies to a new Lark instance that reads as the owner, with workers and OpenViking', () => {
    assert.equal(onboardingApplies(CONFIG), true);
    assert.equal(onboardingApplies({ ...CONFIG, larkMessageAccess: 'bot' }), false, 'reads kept to the bot: nothing to read');
    assert.equal(onboardingApplies({ ...CONFIG, privacyConsent: ['ownerDocs'] }), false, 'no consent to read messages as the owner');
    assert.equal(onboardingApplies({ ...CONFIG, privacyConsent: ['ownerMessages'] }), true);
    assert.equal(onboardingApplies({ ...CONFIG, channel: 'weixin' }), false);
    assert.equal(onboardingApplies({ ...CONFIG, channel: 'weixin', onboarding: 'on' }), true);
    assert.equal(onboardingApplies({ ...CONFIG, onboarding: 'off' }), false);
    assert.equal(onboardingApplies({ ...CONFIG, scheduler: 'inbox' }), false);
    assert.equal(onboardingApplies({ ...CONFIG, openVikingConfigPath: '' }), false);
  });

  it('opens once on a new instance', (t) => {
    const { store, onboarding } = setup(t);
    assert.equal(onboarding.init().status, 'open');
    // A later start, now that the database is used, keeps what the first decided.
    store.ingest(ownerLine());
    assert.equal(onboarding.init().status, 'open');
    assert.equal(onboarding.isOpen(), true);
  });

  it('never opens on an instance that was used before or does not apply', (t) => {
    const used = setup(t, { history: true });
    assert.deepEqual([used.onboarding.init().status, used.onboarding.state().reason], ['done', 'existing']);
    assert.equal(used.onboarding.hint(ownerLine(), { owner: true }), '');
    const tryingOut = setup(t, { history: true, config: { ...CONFIG, onboarding: 'on' } });
    assert.equal(tryingOut.onboarding.init().status, 'open', 'on: opened on a used instance, to try it out');
    const botOnly = setup(t, { config: { ...CONFIG, larkMessageAccess: 'bot' } });
    assert.deepEqual([botOnly.onboarding.init().status, botOnly.onboarding.state().reason], ['done', 'not_applicable']);
  });

  it('carries the guide on the owner\'s direct lines only, while it is open', (t) => {
    const { onboarding } = setup(t);
    onboarding.init();
    assert.equal(onboarding.hint(ownerLine({ senderId: 'ou_lisi' }), { owner: false }), '');
    assert.equal(onboarding.hint(ownerLine({ chatType: 'group' }), { owner: true }), '');
    assert.equal(onboarding.hint(ownerLine({ source: 'slack', connectorInstance: 'slack' }), { owner: true }), '', 'not on the main IM');
    const hint = onboarding.hint(ownerLine(), { owner: true });
    assert.match(hint, /^\[daemon onboarding\] Getting to know the owner is still open on this instance \(the reading has not started\)\. Follow this guide/);
    assert.ok(hint.includes('要不要我花上几分钟看看你最近在做什么？'), 'the opening question');
    assert.ok(!hint.includes('{{'), 'every placeholder filled');
    assert.ok(!hint.includes('<!--'), 'no comment');
    assert.match(hint, /\[\/daemon onboarding\]$/);
    assert.ok(onboarding.state().started_at, 'the first such line starts it');
  });

  it('starts the reading by itself half an hour after the owner\'s last direct line, once, on that line', async (t) => {
    const { onboarding, advance } = setup(t);
    onboarding.init();
    assert.equal(onboarding.dueScan(), null, 'the owner has not written yet');
    onboarding.hint(ownerLine(), { owner: true, seq: 7 });
    advance(ONBOARDING_SCAN_WAIT_MS - 1);
    assert.equal(onboarding.dueScan(), null);
    onboarding.hint(ownerLine(), { owner: true, seq: 9 });
    advance(ONBOARDING_SCAN_WAIT_MS);
    assert.equal(onboarding.dueScan(), 9, 'on their last line');
    const started = [];
    await onboarding.checkScan(async (seq) => { started.push(seq); onboarding.scanStarted('t3'); });
    await onboarding.checkScan(async (seq) => { started.push(seq); });
    assert.deepEqual(started, [9], 'once');
    assert.equal(onboarding.state().scan_task, 't3');
    assert.match(onboarding.hint(ownerLine(), { owner: true, seq: 10 }), /\(the reading started as t3\)/);
    assert.equal(onboarding.scanNote('别看家里群'), `Follow the onboarding scan guide at ${path.join(DEFAULT_PROMPT_DIR, 'onboarding-scan.md')}. What the owner said about it: 别看家里群`);
    // Finished, nothing starts.
    const declined = setup(t);
    declined.onboarding.init();
    declined.onboarding.hint(ownerLine(), { owner: true, seq: 4 });
    declined.onboarding.finish('finished');
    declined.advance(ONBOARDING_SCAN_WAIT_MS);
    assert.equal(declined.onboarding.dueScan(), null);
  });

  it('tells the owner the reading started in the language of their line', () => {
    assert.equal(scanStartLines('好')[0], '好，我开始看了，大概要几分钟，看完来找你 👌');
    assert.match(scanStartLines('好')[1], /\/tasks/);
    assert.match(scanStartLines('sure, go ahead')[0], /^OK, I'm reading now/);
    assert.equal(scanStartLines('')[0], scanStartLines('好')[0]);
  });

  it('names the judge\'s focus only where a judge is set up', (t) => {
    const plain = setup(t);
    plain.onboarding.init();
    assert.ok(!plain.onboarding.hint(ownerLine(), { owner: true }).includes('focus'));
    const judged = setup(t, { config: { ...CONFIG, listenJudge: { api: 'openai', model: 'm' } } });
    judged.onboarding.init();
    assert.match(judged.onboarding.hint(ownerLine(), { owner: true }), /`level` "smart" and `focus`/);
  });

  it('ends after a day without a word from the owner, or when the router finishes it', (t) => {
    const { onboarding, advance, activities } = setup(t);
    onboarding.init();
    advance(3 * ONBOARDING_QUIET_MS);
    assert.equal(onboarding.isOpen(), true, 'not started yet: nothing to wait for');
    assert.ok(onboarding.hint(ownerLine(), { owner: true }));
    advance(ONBOARDING_QUIET_MS - 1);
    assert.ok(onboarding.hint(ownerLine(), { owner: true }), 'each owner line keeps it going');
    advance(ONBOARDING_QUIET_MS + 1);
    assert.equal(onboarding.hint(ownerLine(), { owner: true }), '');
    assert.deepEqual([onboarding.state().status, onboarding.state().reason], ['done', 'quiet']);
    assert.equal(activities.at(-1).kind, 'onboarding.finished');

    const other = setup(t);
    other.onboarding.init();
    assert.equal(other.onboarding.finish('finished'), true);
    assert.equal(other.onboarding.finish('finished'), false, 'once');
    assert.equal(other.onboarding.hint(ownerLine(), { owner: true }), '');
    assert.equal(other.onboarding.init().status, 'done', 'a restart does not open it again');
  });

  it('does not start a week after setup when the owner never wrote in the direct chat', (t) => {
    const { onboarding, advance } = setup(t);
    onboarding.init();
    advance(ONBOARDING_START_MS + 1);
    assert.equal(onboarding.hint(ownerLine(), { owner: true }), '');
    assert.deepEqual([onboarding.state().status, onboarding.state().reason], ['done', 'not_started']);
  });

  it('carries the guide on a task report that answers the owner\'s direct chat', (t) => {
    const { onboarding, store } = setup(t);
    onboarding.init();
    const owner = store.ingest(ownerLine()).inbound;
    const other = store.ingest(ownerLine({ messageId: 'om_lisi123456789', chatId: 'oc_lisi12345678', senderId: 'ou_lisi' })).inbound;
    assert.match(onboarding.reportHint({ origin_seq: owner.seq, origin_chat_type: 'p2p' }), /^\[daemon onboarding\]/);
    assert.equal(onboarding.reportHint({ origin_seq: other.seq, origin_chat_type: 'p2p' }), '');
    onboarding.finish('finished');
    assert.equal(onboarding.reportHint({ origin_seq: owner.seq, origin_chat_type: 'p2p' }), '');
  });
});
