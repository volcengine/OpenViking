// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { removeTempDir } from './safe-rm.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Store } from '../src/store.mjs';
import { cognitionHistoryPrefix } from '../src/cognition.mjs';
import { resolveReplyTarget, scopeContext } from '../src/runtime-input.mjs';
import { chatEvent } from './event-fixture.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function event(id, content = `message ${id}`, overrides = {}) {
  return chatEvent({
    type: 'im.message.receive_v1',
    eventId: `evt-${id}`,
    messageId: `om-${id}`,
    conversationKey: overrides.conversationKey || 'default:tenant:oc-chat:main',
    chatId: 'oc-chat',
    chatType: 'group',
    messageType: 'text',
    senderId: 'ou-user',
    senderType: 'user',
    rootId: null,
    parentId: null,
    threadId: null,
    threadRootId: null,
    content,
    mentions: [],
    createTimeMs: Date.now(),
    raw: { id },
    ...overrides,
  });
}

describe('Store', () => {
  let directory;
  let store;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-store-'));
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
  });

  afterEach(() => {
    try { store.close(); } catch {}
    removeTempDir(directory);
  });

  it('repairs only microsecond Lark card timestamps in stored events and journal copies on upgrade', () => {
    const ms = 1_794_644_646_108;
    const us = ms * 1000 + 987;
    const card = { kind: 'message.action', messageType: 'card_action', createTimeMs: us };
    const insert = (id, fields, reason) => store.ingest(event(id, id, fields), reason).inbound.seq;
    const affected = insert('card', card);
    const ignored = insert('ignored', card, 'ignored');
    const valid = insert('valid', { ...card, createTimeMs: ms });
    const other = insert('other', { ...card, source: 'slack' });
    const message = insert('message', { createTimeMs: us });
    store.db.exec("DELETE FROM meta WHERE key = 'lark_card_time_ms_v1'");
    for (let start = 0; start < 2; start++) {
      store.close();
      store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
      for (const [seq, expected] of [[affected, ms], [ignored, ms], [valid, ms], [other, us], [message, us]]) {
        const row = store.db.prepare('SELECT create_time_ms, event_json FROM connector_events WHERE seq=?').get(seq);
        assert.equal(row.create_time_ms, expected);
        assert.equal(JSON.parse(row.event_json).occurred_at, expected);
        const journal = store.db.prepare('SELECT at_ms, detail_json FROM cognition_journal WHERE inbound_seq=?').get(seq);
        if (seq === ignored) assert.equal(journal, undefined);
        else {
          assert.equal(journal.at_ms, expected);
          assert.equal(JSON.parse(journal.detail_json).event.occurred_at, expected);
        }
      }
    }
  });

  it('shows a group line the last lines before it in its chat, or its thread, from the journal', () => {
    let at = Date.parse('2026-11-19T09:00:00Z');
    const say = (fields) => {
      const event = chatEvent({ chatType: 'group', chatId: 'oc_ctx', senderId: 'ou-qin', createTimeMs: at += 60_000, ...fields });
      return { event, seq: store.ingest(event).inbound.seq };
    };
    const context = ({ event, seq }, options) => scopeContext(store, event, seq, { isOwner: (m) => m.senderId === 'ou-owner', ...options });
    say({ messageId: 'om_ctx1', content: '@_user_1 你来 review 下', mentions: [{ key: '@_user_1', id: 'ou-ptr', name: 'qin-ptr' }] });
    store.reserveOutbox({ connector: 'lark', action: 'message.send', idempotencyKey: 'k1', payload: {}, summary: '我先看下\n稍等', caller: 'router', chatId: 'oc_ctx' });
    say({ messageId: 'om_ctx2', senderId: 'ou-ptr', senderType: 'bot', parentId: 'om_ctx1', content: '建议'.repeat(150) });
    say({ messageId: 'om_ctx3', messageType: 'reaction', kind: 'message.reaction.created', parentId: 'om_ctx2', content: 'THUMBSUP' });
    say({ messageId: 'om_else', chatId: 'oc_else', content: '别的群' });
    say({ messageId: 'om_ctx4', senderId: 'ou-owner', content: '看看日志' });
    const asked = say({ messageId: 'om_ctx5', content: '没看懂' });
    const block = context(asked).split('\n');
    assert.equal(block[0], '[daemon context message_id=om_ctx5: the last 4 lines before it in this chat, oldest first]');
    assert.equal(block[1], '- 2026-11-19T09:01Z from=ou-qin message_id=om_ctx1: @qin-ptr 你来 review 下');
    assert.match(block[2], /^- \S+ from=me: 我先看下 ⏎ 稍等$/);
    assert.match(block[3], /^- 2026-11-19T09:02Z from=ou-ptr sender=bot reply_to=ou-qin message_id=om_ctx2: (建议){100}…$/);
    assert.equal(block[4], '- 2026-11-19T09:05Z from=ou-owner owner=1 message_id=om_ctx4: 看看日志');
    assert.equal(block.length, 5, 'no reaction, no other chat, not the line itself');

    // A short thread opens with its root, then its own lines; the chat's are not in it.
    say({ messageId: 'om_tr1', threadId: 'omt_ctx', threadRootId: 'om_ctx4', parentId: 'om_ctx4', content: '日志在这' });
    const inThread = say({ messageId: 'om_tr2', threadId: 'omt_ctx', threadRootId: 'om_ctx4', parentId: 'om_ctx4', content: '还是不行' });
    assert.deepEqual(context(inThread).split('\n').slice(1), [
      '- 2026-11-19T09:05Z from=ou-owner owner=1 message_id=om_ctx4: 看看日志', '- 2026-11-19T09:07Z from=ou-qin message_id=om_tr1: 日志在这']);
    assert.match(context(inThread), /in this thread/);
    // A direct chat is one exchange already.
    const direct = chatEvent({ chatType: 'p2p', chatId: 'oc_ctx', messageId: 'om_dm1' });
    assert.equal(scopeContext(store, direct, store.ingest(direct).inbound.seq), '');
  });

  it('records an accepted message DONE and deduplicates replay durably', () => {
    assert.equal(store.ingest(event('1')).inserted, true);
    assert.equal(store.ingest(event('1')).inserted, false);
    assert.equal(store.stats().inbound.DONE, 1);

    store.close();
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    assert.equal(store.ingest(event('1')).inserted, false);
  });

  it('resolves a quoted message author from inbound history or the journal', () => {
    store.ingest(event('parent', 'original', { senderId: 'ou-author' }));
    const { message, ...author } = store.resolveMessageAuthor('om-parent');
    assert.deepEqual(author, { kind: 'user', chatId: 'oc-chat', senderId: 'ou-author', senderName: null });
    // The stored message itself, so a quote of it can show how it begins.
    assert.equal(message.messageId, 'om-parent');
    assert.equal(message.content, 'original');
    assert.deepEqual(resolveReplyTarget(store, event('child', 'agreed', { parentId: 'om-parent' })), {
      kind: 'user', chatId: 'oc-chat', senderId: 'ou-author', senderName: null, text: 'original',
    });

    store.appendCognitionJournal({
      kind: 'delivery', messageId: 'om-mine', actor: 'me', chatId: 'oc-chat', text: 'sent by bot',
    });
    assert.deepEqual(store.resolveMessageAuthor('om-mine'), { kind: 'me', text: 'sent by bot' });

    assert.equal(store.resolveMessageAuthor('om-never-seen'), null);
    assert.equal(store.resolveMessageAuthor(null), null);
  });

  it('looks an inbound row up by seq for failure notices', () => {
    const { inbound } = store.ingest(event('7', 'needs a reply'));
    const found = store.inboundBySeq(inbound.seq);
    assert.equal(found.messageId, 'om-7');
    assert.equal(found.content, 'needs a reply');
    assert.equal(store.inboundBySeq(9999), null);
    assert.equal(store.inboundBySeq(null), null);
  });

  it('persists group chat names and applies retry timing without scheduling p2p lookups', () => {
    const now = 1_700_000_000_000;
    const group = event('named-source', 'group message', {
      chatId: 'oc-named-source',
      conversationKey: 'default:tenant:oc-named-source:main',
    });
    const direct = event('direct-source', 'direct message', {
      chatId: 'oc-direct-source',
      chatType: 'p2p',
      conversationKey: 'default:tenant:oc-direct-source:main',
    });
    store.ingest(group, null, now);
    store.ingest(direct, null, now + 1);

    assert.deepEqual(
      store.dueChatNameLookups(now + 2).map((source) => source.chatId),
      [group.chatId],
    );
    assert.equal(store.deferChatSourceName(group.chatId, 'RETRY', now + 5_000, now + 2), true);
    assert.equal(store.chatNameLookupCandidate(group.chatId, now + 4_999), null);
    assert.equal(store.chatNameLookupCandidate(group.chatId, now + 5_000).failureCount, 1);
    assert.equal(
      store.saveChatSourceName(group.chatId, 'Backend 日常群', now + 86_400_000, now + 5_001),
      true,
    );

    const databasePath = path.join(directory, 'state.sqlite3');
    store.close();
    store = new Store(databasePath, quietLogger);
    const persisted = store.db.prepare(`
      SELECT name, lookup_status, failure_count FROM chat_sources WHERE chat_id = ?
    `).get(group.chatId);
    assert.deepEqual({ ...persisted }, {
      name: 'Backend 日常群',
      lookup_status: 'RESOLVED',
      failure_count: 0,
    });
  });

  it('does not persist raw event envelopes and blanks ignored content', () => {
    const accepted = event('raw', 'visible', { raw: { token: 'secret-sentinel' } });
    store.ingest(accepted);
    const acceptedRow = store.db.prepare('SELECT event_json, content, status FROM connector_events WHERE message_id = ?')
      .get(accepted.messageId);
    assert.ok(!acceptedRow.event_json.includes('secret-sentinel'));
    assert.equal(acceptedRow.content, 'visible');
    assert.equal(acceptedRow.status, 'DONE');

    const ignored = event('ignored', 'private ignored body', { raw: { app_secret: 'secret-sentinel' } });
    store.ingest(ignored, 'unsupported_message_type');
    const ignoredRow = store.db.prepare(`
      SELECT event_json, content, mentions_json, status FROM connector_events WHERE message_id = ?
    `).get(ignored.messageId);
    const { event_json, ...fields } = ignoredRow;
    assert.ok(!event_json.includes('private ignored body'));
    assert.deepEqual(fields, {
      content: '',
      mentions_json: '[]',
      status: 'RULE_IGNORED',
    });
  });

  it('records message.received and message.ignored activities', () => {
    store.ingest(event('1', 'hello there'));
    store.ingest(event('2', 'private'), 'unsupported_message_type');
    const kinds = store.listActivities({ limit: 100 }).activities.map((a) => a.kind).sort();
    assert.deepEqual(kinds, ['message.ignored', 'message.received']);
    const serialized = JSON.stringify(store.listActivities({ limit: 100 }).activities);
    assert.equal(serialized.includes('private'), false);
  });

  it('stores one global session shared across chats and clears it durably', () => {
    assert.deepEqual(store.getGlobalSession(), {
      sessionId: null,
      policyHash: null,
      runtime: null,
      epoch: 0,
      syncedThroughSeq: 0,
      sessionReady: false,
    });
    store.setGlobalSession('thread-abc', 'a'.repeat(64));
    assert.deepEqual(store.getGlobalSession(), {
      sessionId: 'thread-abc',
      policyHash: 'a'.repeat(64),
      runtime: 'codex',
      epoch: 1,
      syncedThroughSeq: 0,
      sessionReady: true,
    });

    const databasePath = path.join(directory, 'state.sqlite3');
    store.close();
    store = new Store(databasePath, quietLogger);
    assert.equal(store.getGlobalSession().sessionId, 'thread-abc');
    store.clearGlobalSession();
    assert.equal(store.getGlobalSession().sessionId, null);
  });

  it('rolls back the complete global session tuple when a write fails', () => {
    store.setGlobalSession('stable-session', 'stable-policy', {
      runtime: 'claude',
      epoch: 3,
      syncedThroughSeq: 9,
      sessionReady: true,
    });
    const before = store.getGlobalSession();
    const statement = store.setMetaStatement;
    let writes = 0;
    store.setMetaStatement = {
      run(...args) {
        writes += 1;
        if (writes === 3) throw new Error('injected session tuple failure');
        return statement.run(...args);
      },
    };

    assert.throws(() => store.setGlobalSession('phantom-session', 'phantom-policy', {
      runtime: 'claude',
      epoch: 4,
      syncedThroughSeq: 0,
      sessionReady: false,
    }), /injected session tuple failure/);
    store.setMetaStatement = statement;
    assert.deepEqual(store.getGlobalSession(), before);
  });

  it('marks the owned session unresumable only under the current authority', () => {
    const cognition = store.initializeCognition('claude', 'claude-authority');
    store.setGlobalSession('sess-live1234', 'policy-hash', {
      runtime: 'claude',
      epoch: cognition.epoch,
      syncedThroughSeq: 4,
      sessionReady: true,
    });

    assert.equal(store.markOwnedSessionUnresumable({
      runtime: 'claude',
      authorityToken: 'stale-authority',
      sessionId: 'sess-live1234',
      epoch: cognition.epoch,
    }), false);
    assert.equal(store.getGlobalSession().sessionReady, true);

    assert.equal(store.markOwnedSessionUnresumable({
      runtime: 'claude',
      authorityToken: 'claude-authority',
      sessionId: 'sess-live1234',
      epoch: cognition.epoch,
    }), true);
    const session = store.getGlobalSession();
    assert.equal(session.sessionReady, false);
    assert.equal(session.sessionId, 'sess-live1234');
    assert.equal(session.syncedThroughSeq, 4);
  });

  it('lets a delta catch-up skip the runtime own committed outbound rows', () => {
    const { epoch } = store.initializeCognition('claude', 'token-own');
    store.appendCognitionJournal({ kind: 'inbound', actor: 'ou_user123456', chatId: 'oc-chat', messageId: 'om-q1', text: 'question' });
    store.appendCognitionJournal({ kind: 'outbound', chatId: 'oc-chat', actor: 'me', text: 'own committed answer', runtimeToken: 'token-own' });
    store.appendCognitionJournal({ kind: 'outbound', chatId: 'oc-chat', actor: 'me', status: 'UNCERTAIN', text: 'own uncertain send', runtimeToken: 'token-own' });
    store.appendCognitionJournal({ kind: 'outbound', chatId: 'oc-chat', actor: 'me', text: 'other runtime send', runtimeToken: 'token-other' });
    store.appendCognitionJournal({ kind: 'control', actor: 'daemon', text: 'effort changed' });

    const all = store.cognitionJournal(epoch);
    assert.equal(all.length, 5);
    const filtered = store.cognitionJournal(epoch, Number.MAX_SAFE_INTEGER, 0, {
      excludeCommittedOutboundFrom: 'token-own',
    });
    assert.deepEqual(filtered.map((row) => row.text), [
      'question',
      'own uncertain send',
      'other runtime send',
      'effort changed',
    ]);

    // A delta that only contained the runtime's own committed sends produces no
    // prefix text at all, while still advancing the cursor.
    const head = store.cognitionJournalHead(epoch);
    const emptyDelta = cognitionHistoryPrefix(store, epoch, 2, 1);
    assert.equal(emptyDelta.text, '');
    assert.equal(emptyDelta.throughSeq, 2);
    // A fresh session reads every sent line back, its own too, but no control row.
    const fresh = cognitionHistoryPrefix(store, epoch, head).text;
    assert.match(fresh, /question[^]*own committed answer[^]*own uncertain send[^]*other runtime send/);
    assert.doesNotMatch(fresh, /effort changed/);
  });

  it('atomically advances cognition and publishes a prepared session', () => {
    const before = store.initializeCognition('claude', 'claude-authority');
    store.setGlobalSession('sesn-old123456', 'old-policy', {
      runtime: 'claude',
      epoch: before.epoch,
      syncedThroughSeq: 7,
    });
    const cognition = store.commitCognitionSessionRotation({
      runtime: 'claude',
      authorityToken: 'claude-authority',
      nextAuthorityToken: 'claude-authority-next',
      sessionId: 'sesn-new123456',
      policyHash: 'new-policy',
      expectedEpoch: before.epoch,
      settings: { claude_model: 'sonnet' },
    });
    assert.equal(cognition.epoch, before.epoch + 1);
    assert.equal(cognition.authorityToken, 'claude-authority-next');
    assert.deepEqual(store.getGlobalSession(), {
      sessionId: 'sesn-new123456',
      policyHash: 'new-policy',
      runtime: 'claude',
      epoch: cognition.epoch,
      syncedThroughSeq: 0,
      sessionReady: true,
    });
    assert.equal(store.getSetting('claude_model'), 'sonnet');
    assert.throws(() => store.commitCognitionSessionRotation({
      runtime: 'claude',
      authorityToken: 'stale-authority',
      sessionId: 'sesn-phantom123',
      policyHash: 'phantom-policy',
      expectedEpoch: cognition.epoch,
    }), /authority changed/);
    assert.equal(store.getGlobalSession().sessionId, 'sesn-new123456');
  });

  it('publishes a runtime session handle only for the session it belongs to', () => {
    const before = store.initializeCognition('dsh', 'dsh-authority');
    store.setGlobalSession('sesn-first', 'first-policy', {
      runtime: 'dsh',
      epoch: before.epoch,
      nativeSessionId: 41,
    });
    assert.equal(store.getNativeSessionId(), 41);

    store.commitCognitionSessionRotation({
      runtime: 'dsh',
      authorityToken: 'dsh-authority',
      sessionId: 'sesn-second',
      policyHash: 'second-policy',
      expectedEpoch: before.epoch,
      nativeSessionId: 42,
    });
    assert.equal(store.getGlobalSession().sessionId, 'sesn-second');
    assert.equal(store.getNativeSessionId(), 42);

    // A handle cannot outlive the session it was stored with: a payload naming
    // another session is ignored rather than handed to the current one.
    store.setGlobalSession('sesn-third', 'third-policy', { runtime: 'dsh' });
    assert.equal(store.getNativeSessionId(), null);
    store.setGlobalSession('sesn-second', 'second-policy', { runtime: 'dsh' });
    assert.equal(store.getNativeSessionId(), null);

    // A rejected rotation publishes neither half of the pair.
    assert.throws(() => store.commitCognitionSessionRotation({
      runtime: 'dsh',
      authorityToken: 'stale-authority',
      sessionId: 'sesn-phantom',
      policyHash: 'phantom-policy',
      expectedEpoch: store.getCognitionState().epoch,
      nativeSessionId: 43,
    }), /authority changed/);
    assert.equal(store.getNativeSessionId(), null);

    store.clearGlobalSession();
    assert.equal(store.getNativeSessionId(), null);
  });

  it('advances accepted session context only for the current cognition owner', () => {
    const cognition = store.initializeCognition('codex', 'codex-authority');
    assert.equal(store.publishOwnedSession({
      runtime: 'codex',
      authorityToken: cognition.authorityToken,
      sessionId: 'thread-codex-active',
      policyHash: 'codex-policy',
      epoch: cognition.epoch,
      acceptedThroughSeq: 2,
    }), true);
    assert.equal(store.advanceOwnedSessionAcceptance({
      runtime: 'codex',
      authorityToken: cognition.authorityToken,
      sessionId: 'thread-codex-active',
      epoch: cognition.epoch,
      acceptedThroughSeq: 7,
    }), true);
    assert.equal(store.getGlobalSession().syncedThroughSeq, 7);

    store.commitRuntimeSwitch({
      runtime: 'claude',
      authorityToken: 'claude-authority',
      sessionId: 'session-claude-active',
      policyHash: 'claude-policy',
      epoch: cognition.epoch,
      expectedRuntime: cognition.runtime,
      expectedAuthorityToken: cognition.authorityToken,
    });
    assert.equal(store.advanceOwnedSessionAcceptance({
      runtime: 'codex',
      authorityToken: cognition.authorityToken,
      sessionId: 'thread-codex-active',
      epoch: cognition.epoch,
      acceptedThroughSeq: 11,
    }), false);
    assert.equal(store.publishOwnedSession({
      runtime: 'codex',
      authorityToken: cognition.authorityToken,
      sessionId: 'thread-codex-late',
      policyHash: 'codex-policy',
      epoch: cognition.epoch,
      acceptedThroughSeq: 11,
    }), false);
    assert.deepEqual(store.getGlobalSession(), {
      sessionId: 'session-claude-active',
      policyHash: 'claude-policy',
      runtime: 'claude',
      epoch: cognition.epoch,
      syncedThroughSeq: 0,
      sessionReady: true,
    });
  });

  it('rejects a runtime switch staged under a superseded authority token', () => {
    const cognition = store.initializeCognition('codex', 'codex-old-authority');
    store.setGlobalSession('thread-codex-active', 'codex-policy', {
      runtime: 'codex',
      epoch: cognition.epoch,
      syncedThroughSeq: 7,
    });
    store.initializeCognition('codex', 'codex-new-authority');

    assert.throws(() => store.commitRuntimeSwitch({
      runtime: 'claude',
      authorityToken: 'claude-authority',
      sessionId: 'session-claude-candidate',
      policyHash: 'claude-policy',
      epoch: cognition.epoch,
      expectedRuntime: 'codex',
      expectedAuthorityToken: 'codex-old-authority',
    }), /authority changed during runtime switch/);
    assert.deepEqual(store.getGlobalSession(), {
      sessionId: 'thread-codex-active',
      policyHash: 'codex-policy',
      runtime: 'codex',
      epoch: cognition.epoch,
      syncedThroughSeq: 7,
      sessionReady: true,
    });
  });

  it('prunes old inbound but keeps the append-only activity ledger', () => {
    store.ingest(event('old', 'old body'), null, 1_000);
    const before = store.listActivities({ limit: 100 }).activities;
    const removed = store.prune(1_000, 10_000);
    assert.ok(removed.inbound > 0);
    assert.equal(store.stats().activities, before.length);
    assert.deepEqual(
      store.listActivities({ limit: 100 }).activities.map((item) => item.id),
      before.map((item) => item.id),
    );
  });
});

describe('decision ledger', () => {
  it('upgrades an existing decisions table without losing its outcomes', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-decision-upgrade-'));
    t.after(() => removeTempDir(directory));
    const file = path.join(directory, 'state.sqlite3');
    const old = new Store(file, quietLogger);
    const inbound = old.ingest(event('legacy-decision')).inbound;
    old.db.exec(`DROP TABLE decisions;
      CREATE TABLE decisions (
        connector_instance TEXT NOT NULL, event_id TEXT NOT NULL, seq INTEGER NOT NULL,
        scope_key TEXT NOT NULL, outcome TEXT NOT NULL, decided_at_ms INTEGER NOT NULL,
        PRIMARY KEY (connector_instance, event_id)
      )`);
    const row = old.db.prepare('SELECT * FROM connector_events WHERE seq = ?').get(inbound.seq);
    old.db.prepare('INSERT INTO decisions VALUES (?, ?, ?, ?, ?, ?)').run(
      row.connector_instance, row.event_id, row.seq, row.scope_key, 'silent', 1000);
    old.close();
    const store = new Store(file, quietLogger);
    t.after(() => store.close());
    assert.equal(store.decisionOutcome(inbound.seq), 'silent');
    assert.equal(store.decisionFor(row.connector_instance, row.event_id).covered_by, null);
    store.recordDecision({ row, outcome: 'delivered', coveredBy: 'newer-event' });
    assert.equal(store.decisionFor(row.connector_instance, row.event_id).covered_by, 'newer-event');
  });

  it('adds the table to an existing database, applies decision outcome priority, and prunes old decisions', (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-decisions-'));
    t.after(() => removeTempDir(directory));
    const file = path.join(directory, 'state.sqlite3');
    // A database from before the ledger existed.
    const old = new Store(file, quietLogger);
    old.ingest(event('kept'));
    old.db.exec('DROP TABLE decisions');
    old.close();

    const store = new Store(file, quietLogger);
    t.after(() => store.close());
    const row = store.db.prepare("SELECT * FROM connector_events WHERE event_id = 'evt-kept'").get();
    assert.equal(store.recordDecision({ row, outcome: 'missing' }, 500).created, true);
    assert.equal(store.decisionOutcome(row.seq), 'missing');
    assert.equal(store.recordDecision({ row, outcome: 'silent' }, 1_000).created, true);
    assert.equal(store.recordDecision({ row, outcome: 'silent' }, 1_000).created, false);
    assert.equal(store.decisionOutcome(row.seq), 'silent');
    assert.equal(store.recordDecision({ row, outcome: 'missing' }, 1_500).created, false);
    assert.equal(store.decisionOutcome(row.seq + 1), null);
    const upgraded = store.recordDecision({ row, outcome: 'delivered' }, 2_000);
    assert.deepEqual([upgraded.created, upgraded.previous, upgraded.row.outcome], [true, 'silent', 'delivered']);
    assert.equal(store.recordDecision({ row, outcome: 'silent' }, 3_000).created, false);
    assert.equal(store.recordDecision({ row, outcome: 'missing' }, 3_000).created, false);
    assert.equal(store.decisionOutcome(row.seq), 'delivered');

    assert.equal(store.prune(1_000, 2_500).decisions, 0);
    assert.equal(store.prune(1_000, 3_500).decisions, 1);
    assert.equal(store.decisionFor('lark', 'evt-kept'), null);
  });
});

describe('listen gate rows', () => {
  let directory;
  let store;
  let at;
  // A group line in oc_room, or in its thread when threadId is given.
  const say = (id, fields = {}, listen = null) => store.ingest(chatEvent({
    chatType: 'group', chatId: 'oc_room', messageId: `om_${id}`, content: `line ${id}`, createTimeMs: at += 1_000, ...fields,
  }), null, at, { listen }).inbound;
  const send = ({ action = 'message.send', inbound = null, payload = {}, status = 'SENT', now = at, chatId = 'oc_room',
    threadId = null, messageId = null, caller = 'agent' } = {}) => {
    const { id } = store.reserveOutbox({ connector: 'lark', action, idempotencyKey: `k${at += 1_000}`, payload, summary: 'answer',
      caller, chatId, threadId, inboundSeq: inbound?.seq ?? null }, now);
    store.settleOutbox(id, status, status === 'SENT' ? { result: { message_id: messageId } } : { error: 'timeout' }, now);
    return id;
  };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-listen-'));
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    at = Date.parse('2026-12-07T09:00:00Z');
  });

  afterEach(() => {
    try { store.close(); } catch {}
    removeTempDir(directory);
  });

  it('keeps a confirmed message and its published card text together across late callbacks', () => {
    const create = key => store.reserveOutbox({ connector: 'lark', action: 'message.send',
      idempotencyKey: key, payload: {}, caller: 'agent', summary: 'card', chatId: 'oc_room' }).id;
    const row = id => store.db.prepare(`SELECT o.status, o.remote_message_id, j.text, j.status AS journal
      FROM outbox o JOIN cognition_journal j ON j.dedupe_key = 'outbox:' || o.id WHERE o.id = ?`).get(id);
    const id = create('confirmed');
    store.settleOutbox(id, 'UNCERTAIN', { error: 'timeout' });
    store.settleOutbox(id, 'SENT', { result: { message_id: 'first' }, journalText: 'Published' });
    store.settleOutbox(id, 'UNCERTAIN', { error: 'late timeout' });
    store.settleOutbox(id, 'FAILED', { error: 'late rejection' });
    store.settleOutbox(id, 'SENT', { result: { message_id: 'late' }, journalText: 'Wrong' });
    assert.deepEqual({ ...row(id) }, { status: 'SENT', remote_message_id: 'first', text: 'Published', journal: 'COMMITTED' });
    const failed = create('rejected');
    store.settleOutbox(failed, 'FAILED', { error: 'rejected' });
    store.settleOutbox(failed, 'SENT', { result: { message_id: 'late' }, journalText: 'Wrong' });
    assert.deepEqual({ ...row(failed) }, { status: 'FAILED', remote_message_id: null, text: 'card', journal: 'FAILED' });
  });

  it('adds the listen column to a database from before it, leaving old rows routed', () => {
    say('old');
    store.db.exec('ALTER TABLE connector_events DROP COLUMN listen');
    store.close();
    store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
    assert.equal(store.inboundBySeq(1).listen, null);
    assert.equal(say('new', {}, 'held').listen, 'held');
  });

  it('stores the verdict, returns it on readers, and records it in the received activity', () => {
    const held = store.ingest(chatEvent({ chatType: 'group', chatId: 'oc_room', messageId: 'om_h' }), null, at,
      { listen: 'held', listenMeta: { level: 'mention', reasons: ['no_signal'] } }).inbound;
    store.ingest(chatEvent({ chatType: 'group', chatId: 'oc_room', messageId: 'om_r' }), null, at,
      { listenMeta: { level: 'mention', reasons: ['mention'] } });
    assert.equal(held.listen, 'held');
    assert.equal(store.getInboundByMessage.get('lark', 'om_h').listen, 'held');
    assert.equal(store.resolveMessageAuthor('om_h').message.listen, 'held');
    const metadata = store.listActivities({ limit: 10 }).activities.map(({ metadata: m }) => [m.listen, m.level, m.reasons]);
    assert.deepEqual(metadata.sort(), [['held', 'mention', ['no_signal']], ['routed', 'mention', ['mention']]]);
    say('plain');
    assert.equal(store.listActivities({ limit: 1 }).activities[0].metadata.listen, undefined, 'ungated lines carry no verdict');
  });

  it('lists waiting lines (pending and judge) by scope in seq order and settles only those', () => {
    const a = say('a', {}, 'pending');
    say('b', {}, 'held');
    const c = say('c', {}, 'judge');
    const t = say('t', { threadId: 'omt_1' }, 'judge');
    assert.deepEqual(store.waitingListenScopes().sort(), [a.scopeKey, t.scopeKey].sort());
    assert.equal(store.newestWaitingListen(a.scopeKey), c.seq);
    assert.deepEqual(store.waitingListen(a.scopeKey, a.seq).map((row) => row.messageId), ['om_a'], 'only up to the bound');
    const waiting = store.waitingListen(a.scopeKey, c.seq);
    assert.deepEqual(waiting.map((row) => [row.messageId, row.seq, row.listen]), [['om_a', a.seq, 'pending'], ['om_c', c.seq, 'judge']]);
    assert.equal(waiting[0].content, 'line a', 'the event itself, ready to route');
    assert.throws(() => store.setListen([a.seq], 'judge'), /unknown listen value/);
    assert.equal(store.setListen([c.seq, a.seq + 1], 'pending'), 1, 'a judge candidate waits as pending; a held row stays');
    assert.equal(store.setListen([a.seq, a.seq + 1, c.seq], null), 2, 'a held row is not released');
    assert.equal(store.setListen([t.seq], 'held'), 1);
    assert.deepEqual(store.waitingListenScopes(), []);
    assert.equal(store.newestWaitingListen(a.scopeKey), null);
    assert.equal(store.inboundBySeq(a.seq + 1).listen, 'held');
  });

  it('fences a reply only with routed lines', () => {
    const asked = say('asked');
    say('waiting', {}, 'pending');
    say('candidate', {}, 'judge');
    say('aside', {}, 'held');
    assert.equal(store.newerAcceptedSeq(asked.scopeKey, asked.seq), null);
    assert.deepEqual(store.newerAccepted(asked.scopeKey, asked.seq, 5), { total: 0, rows: [] });
    const next = say('next');
    assert.equal(store.newerAcceptedSeq(asked.scopeKey, asked.seq), next.seq);
    assert.deepEqual(store.newerAccepted(asked.scopeKey, asked.seq, 5).rows.map((row) => row.messageId), ['om_next']);
  });

  it('knows whom the agent answered in a chat lately', () => {
    const since = at;
    const query = (senderId, extra = {}) => store.answeredSender({ connector: 'lark', chatId: 'oc_room', senderId, sinceMs: since, ...extra });
    const qin = say('q', { senderId: 'ou-qin' });
    const li = say('l', { senderId: 'ou-li' });
    const bo = say('b', { senderId: 'ou-bo' });
    send({ action: 'message.reply', inbound: qin });
    send({ inbound: li, status: 'UNCERTAIN' });
    send({ action: 'message.reaction', inbound: bo });
    send({ inbound: bo, caller: 'daemon' });
    assert.equal(query('ou-qin'), true);
    assert.equal(query('ou-li'), true, 'an uncertain send may have reached them');
    assert.equal(query('ou-bo'), false, 'a reaction or a daemon notice is not an answer');
    assert.equal(query('ou-qin', { sinceMs: at + 1 }), false, 'too long ago');
    assert.equal(query('ou-qin', { chatId: 'oc_other' }), false);
  });

  it('knows the threads the agent has a part in', () => {
    const since = at;
    const query = (fields) => store.spokeInThread({ connector: 'lark', chatId: 'oc_room', sinceMs: since, ...fields });
    send({ messageId: 'om_mine' });
    assert.equal(query({ threadId: 'omt_a', threadRootId: 'om_mine' }), true, 'the root is mine, however old');
    assert.equal(query({ threadId: 'omt_b', threadRootId: 'om_theirs' }), false);
    send({ threadId: 'omt_b' });
    assert.equal(query({ threadId: 'omt_b', threadRootId: 'om_theirs' }), true, 'I spoke in it');
    assert.equal(query({ threadId: 'omt_b', threadRootId: 'om_theirs', sinceMs: at + 1 }), false);
    send({ action: 'message.reply', payload: { message_id: 'om_root_c' } });
    assert.equal(query({ threadId: 'omt_c', threadRootId: 'om_root_c' }), true, 'I replied to its root');
    assert.equal(query({ threadId: null, threadRootId: null }), false, 'the main chat is not a thread');
  });

  it('catches a wake up on the lines since the scope was last routed', () => {
    say('seen');
    send();
    say('h1', {}, 'held');
    say('r1', { messageType: 'reaction', kind: 'message.reaction.created', parentId: 'om_h1' }, 'held');
    say('h2', {}, 'held');
    say('t1', { threadId: 'omt_x' }, 'held');
    const wake = say('wake');
    const catchUp = (options) => store.catchUp({ scopeKey: wake.scopeKey, chatId: 'oc_room', inboundSeq: wake.seq, ...options });
    const ids = ({ rows }) => rows.map((row) => row.messageId ?? row.kind);
    assert.deepEqual(ids(catchUp({ limit: 20 })), ['outbound', 'om_h1', 'om_h2']);
    assert.deepEqual(catchUp({ limit: 2 }).total, 3, 'the reaction says nothing and the thread is elsewhere');
    assert.deepEqual(ids(catchUp({ limit: 2 })), ['om_h1', 'om_h2']);
    const padded = catchUp({ limit: 20, min: 5 });
    assert.deepEqual([ids(padded), padded.total], [['om_seen', 'outbound', 'om_h1', 'om_h2'], 3], 'earlier lines fill up to min');
    const inThread = say('t2', { threadId: 'omt_x' });
    assert.deepEqual(ids(store.catchUp({ scopeKey: inThread.scopeKey, chatId: 'oc_room', threadId: 'omt_x', inboundSeq: inThread.seq, limit: 20 })), ['om_t1']);
  });

  it('counts held lines since a time', () => {
    say('old', {}, 'held');
    const since = at + 1;
    say('a', {}, 'held');
    say('b', {}, 'held');
    say('c', { chatId: 'oc_else' }, 'held');
    say('d', {}, 'pending');
    assert.equal(store.heldCount(since), 3);
  });

  it('names a sender on an instance by the newest line that carries a name', () => {
    say('a', { senderId: 'wx_owner', senderName: '王一' });
    say('b', { senderId: 'wx_owner', senderName: '老王' });
    say('c', { senderId: 'wx_owner' });
    say('d', { senderId: 'wx_owner', senderName: '别处', connectorInstance: 'weixin-2' });
    assert.equal(store.latestSenderName('lark', 'wx_owner'), '老王');
    assert.equal(store.latestSenderName('lark', 'wx_else'), null);
  });

  it('knows the people a chat has shown by name: who wrote there and whom they mentioned', () => {
    say('a', { senderId: 'ou_wang', senderName: '王一', mentions: [{ key: '@_user_1', id: 'ou_zoe', name: 'Zoe' }] });
    say('b', { senderId: 'ou_wang', senderName: '老王', mentions: [{ key: '@_user_1', id: null, name: '所有人' }] });
    say('c', { senderId: 'ou_anon' });
    say('d', { senderId: 'ou_far', senderName: 'Far', chatId: 'oc_else' });
    assert.deepEqual(store.chatPeople('oc_room'), [{ id: 'ou_wang', name: '老王' }, { id: 'ou_zoe', name: 'Zoe' }]);
  });

  it('uses the message and waiting indexes for quotes and group listening', () => {
    store.waitingListenScopes(); // Initializes the three queries after the listen migration.
    const plan = (statement) => store.db.prepare(`EXPLAIN QUERY PLAN ${statement.sourceSQL}`)
      .all().map((row) => row.detail).join('\n');
    assert.match(plan(store.getJournalActorByMessage),
      /SEARCH cognition_journal USING (?:COVERING )?INDEX cognition_journal_message\b/);
    const { rows, newest, scopes } = store.waitingQueries;
    for (const query of [rows, newest]) {
      assert.match(plan(query), /SEARCH connector_events USING (?:COVERING )?INDEX connector_events_waiting\b/);
    }
    // Restoring all scopes may scan the entire partial index.
    assert.match(plan(scopes), /USING (?:COVERING )?INDEX connector_events_waiting\b/);
  });

  it('serves stickiness, catch-up, held counts and sender names from indexes', () => {
    const plans = [];
    const prepare = store.db.prepare.bind(store.db);
    store.db.prepare = (sql) => {
      if (/^\s*SELECT/.test(sql)) plans.push(prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((row) => row.detail).join(' '));
      return prepare(sql);
    };
    store.answeredSender({ connector: 'lark', chatId: 'oc_room', senderId: 'ou-qin', sinceMs: 0 });
    store.spokeInThread({ connector: 'lark', chatId: 'oc_room', threadId: 'omt_a', threadRootId: 'om_root', sinceMs: 0 });
    // The judge's lines before a batch are catch-up's, with a floor as high as the limit.
    store.catchUp({ scopeKey: 'scope', chatId: 'oc_room', inboundSeq: 1, limit: 10, min: 10 });
    store.heldCount(0);
    store.latestSenderName('lark', 'ou-qin');
    store.chatPeople('oc_room');
    assert.ok(plans.some((plan) => /USING INDEX connector_events_sender/.test(plan)));
    assert.ok(plans.some((plan) => /USING INDEX connector_events_chat\b/.test(plan)));
    assert.equal(plans.filter((plan) => /USING INDEX outbox_chat_updated/.test(plan)).length, 2);
    assert.equal(plans.filter((plan) => /USING INDEX cognition_journal_inbound/.test(plan)).length, 2);
    assert.ok(plans.some((plan) => /USING INDEX connector_events_received_at/.test(plan)));
    assert.ok(plans.some((plan) => /USING INDEX cognition_journal_chat_thread/.test(plan)));
    for (const plan of plans) assert.doesNotMatch(plan, /\bSCAN\b/);
  });
});
