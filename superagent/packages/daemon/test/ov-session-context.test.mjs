// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { Store } from '../src/store.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OVSessionClient, OVSessionContext, withoutWorkingMemory } from '../src/ov-session-context.mjs';
import { HISTORY_TOKENS, cognitionHistoryPrefix } from '../src/cognition.mjs';
import { OVUnavailableError } from '../src/ov-connection.mjs';
import { estimateTokens } from '../src/token-estimate.mjs';
import { chatEvent, subjectEvent } from './event-fixture.mjs';

const logger = { debug() {}, info() {}, warn() {}, error() {} };
// Writes the epoch's journal to OV as the idle checkpoint does, without its commit.
const syncNow = (service, epoch) => service.run(async () => {
  await service.sync(await service.session(epoch), epoch, service.store.cognitionJournalHead(epoch));
});
function setup(t) {
  const store = new Store(':memory:', logger);
  const { epoch } = store.initializeCognition('codex', 'owner');
  // Latest OV with Working Memory off: a completed archive leaves no overview
  // and drops out of /context.
  const client = {
    // The namespace an authenticated connection writes to (OVSessionClient.check).
    namespace: 'test-namespace',
    messages: [], archives: 0, failed: 0, writes: 0, commits: 0, pending: 0,
    async create(id) { this.sessionId = id; return { session_id: id, uri: `viking://session/${id}` }; },
    async append(id, message) {
      this.writes++;
      this.messages.push({ ...message, parts: [{ type: 'text', text: message.content }] });
      if (this.timeout) { this.timeout = false; throw new Error('timeout'); }
    },
    async read() { return this.messages.map((m) => JSON.stringify(m)).join('\n'); },
    async request(route) {
      if (!this.sessionId || route !== `/sessions/${this.sessionId}`) throw new OVUnavailableError('Session not found', 404);
      return { session_id: this.sessionId, uri: `viking://session/${this.sessionId}`, pending_tokens: this.pending };
    },
    async commit() {
      this.commits++;
      if (this.commitTimeout) { this.commitTimeout = false; throw new OVUnavailableError('timeout'); }
      this.archives++; this.pending = 0; this.messages = this.messages.slice(-10);
    },
    async context() { return { messages: this.messages, latest_archive_overview: '',
      stats: { totalArchives: this.archives, failedArchives: this.failed } }; },
  };
  const warnings = [];
  const infos = [];
  const service = new OVSessionContext(store, client, { ...logger,
    info: (event, fields) => infos.push({ event, ...fields }), warn: (event, fields) => warnings.push({ event, ...fields }) });
  t.after(() => { service.stop(); store.close(); });
  const append = (text) => store.appendCognitionJournal({ kind: 'inbound', actor: 'user', chatId: 'chat', messageId: 'message', text });
  return { store, epoch, client, service, append, warnings, infos };
}

test('the session survives service recreation, and history is read from the journal, never from OV', async (t) => {
  const { store, epoch, client, service, append } = setup(t);
  append('one'); append('two');
  await syncNow(service, epoch);
  const restored = new OVSessionContext(store, client, logger);
  await syncNow(restored, epoch);
  assert.equal(client.writes, 2);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM ov_session_sync').get().n, 1);
  client.context = async () => { throw new Error('history must not wait for OV'); };
  const head = store.cognitionJournalHead(epoch);
  assert.match(cognitionHistoryPrefix(store, epoch, head).text, /\] one[^]*\] two/);
  assert.equal(cognitionHistoryPrefix(store, epoch, head, 1).text, '');
  assert.doesNotMatch(cognitionHistoryPrefix(store, epoch, head - 1).text, /\] two/);
});

test('uncertain successful append reconciles source ID after restart', async (t) => {
  const { store, epoch, client, service, append } = setup(t);
  append('only once'); client.timeout = true;
  await assert.rejects(syncNow(service, epoch), /timeout/);
  const restored = new OVSessionContext(store, client, logger);
  await syncNow(restored, epoch);
  assert.equal(client.writes, 1);
  assert.equal(store.db.prepare('SELECT pending_seq FROM ov_session_sync').get().pending_seq, null);
});

test('each line reaches OV as its speaker\'s words with no peer; agent lines are assistant; control lines stay out', async (t) => {
  const { store, epoch, client, service } = setup(t);
  const inbound = (actor, owner, text) => store.appendCognitionJournal({ kind: 'inbound', actor, chatId: 'oc-chat', messageId: text, text,
    metadata: { event: chatEvent({ senderId: actor, messageId: text, content: text }).envelope, owner } });
  inbound('ou_owner', true, 'owner line');
  inbound('ou_zhiheng', false, 'someone else');
  // A line journaled before #7092 dropped peers still carries one: never sent.
  store.appendCognitionJournal({ kind: 'inbound', actor: 'ou_old', chatId: 'oc-chat', messageId: 'old', text: 'old line',
    metadata: { event: chatEvent({ senderId: 'ou_old', messageId: 'old', content: 'old line' }).envelope, peer: 'lark-ou_old' } });
  store.appendCognitionJournal({ kind: 'outbound', text: 'agent reply' });
  store.appendCognitionJournal({ kind: 'control', actor: 'ou_owner', text: 'slash command /new' });
  // A reminder the agent set: an event without a sender.
  store.appendCognitionJournal({ kind: 'inbound', actor: 'unknown', text: 'reminder', metadata: { event: subjectEvent().envelope } });
  await syncNow(service, epoch);
  assert.deepEqual(client.messages.map(({ role, peer_id: peer }) => [role, peer ?? null]), [
    ['user', null], ['user', null], ['user', null], ['assistant', null], ['assistant', null],
  ]);
  assert.doesNotMatch(client.messages.map((message) => message.content).join('\n'), /slash command/);
});

test('cancelled journal rows are skipped while syncing to OV, and in the history', async (t) => {
  const { store, epoch, client, service, append } = setup(t);
  append('first');
  store.appendCognitionJournal({ kind: 'outbound', status: 'CANCELLED', text: 'cancelled' });
  append('second');

  await syncNow(service, epoch);

  assert.equal(client.writes, 2);
  assert.match(client.messages[0].content, /first/);
  assert.match(client.messages[1].content, /second/);
  assert.doesNotMatch(client.messages.map((message) => message.content).join('\n'), /cancelled/);
  const prefix = cognitionHistoryPrefix(store, epoch, store.cognitionJournalHead(epoch)).text;
  assert.match(prefix, /first[^]*second/);
  assert.doesNotMatch(prefix, /cancelled/);
});

test('history is the newest journal lines up to the token budget OV kept live, whatever OV archived', async (t) => {
  const { store, epoch, client, service, append } = setup(t);
  // 300 lines of about 270 tokens: some 80,000 tokens in all.
  for (let i = 0; i < 300; i++) append(`message ${i} ${'x'.repeat(1_000)}`);
  store.appendCognitionJournal({ kind: 'control', actor: 'owner', text: 'slash command /runtime' });
  client.pending = 30_000;
  await service.checkpoint(epoch);
  assert.ok(client.archives >= 1);
  const prefix = cognitionHistoryPrefix(store, epoch, store.cognitionJournalHead(epoch)).text;
  assert.match(prefix, /message 299 /);
  assert.doesNotMatch(prefix, /message 0 /);
  assert.doesNotMatch(prefix, /slash command/);
  assert.ok(estimateTokens(prefix) <= HISTORY_TOKENS + 200, 'within the budget, but for the header and footer');
  assert.ok(estimateTokens(prefix) > HISTORY_TOKENS - 1_000, 'and no shorter than it has to be');
  assert.doesNotMatch(prefix, /epoch/i);
  assert.match(prefix, /read_openviking_session_context with query.*include_past_sessions=true/);
});

test("the read tool's context never carries an older OV's Working Memory", () => {
  const checkpoint = { id: 'checkpoint_archive_001_m', role: 'assistant', message_kind: 'checkpoint',
    parts: [{ type: 'context', context_type: 'memory', abstract: 'checkpoint summary' }], source_message_ids: [] };
  const message = { role: 'user', parts: [{ type: 'text', text: 'recent message' }] };
  const context = withoutWorkingMemory({ latest_archive_overview: '# Working Memory\nbloated summary',
    pre_archive_abstracts: ['abstract'], messages: [message, checkpoint] });
  assert.deepEqual(context, { messages: [message] });
});

test('a long backlog is archived as it goes, about once per 24,000 pending tokens, not in one commit at the end', async (t) => {
  const { store, epoch, client, service, append } = setup(t);
  const appendRemote = client.append.bind(client);
  const pendingAtCommit = [];
  client.append = async (id, message) => { await appendRemote(id, message); client.pending += estimateTokens(message.content); };
  const commitRemote = client.commit.bind(client);
  client.commit = async (...args) => { pendingAtCommit.push(client.pending); return commitRemote(...args); };
  // About 520 tokens a line: some 104,000 tokens.
  for (let i = 0; i < 200; i++) append(`backlog ${i} ${'y'.repeat(2_000)}`);
  await service.checkpoint(epoch);
  assert.equal(client.writes, 200);
  assert.ok(pendingAtCommit.length >= 4, `committed ${pendingAtCommit.length} times`);
  assert.ok(pendingAtCommit.every((pending) => pending >= 24_000 && pending < 30_000), String(pendingAtCommit));
  assert.equal(store.db.prepare('SELECT archived_seq FROM ov_session_sync').get().archived_seq > 0, true);
});

test('a long sync says how far it is, and when it has caught up', async (t) => {
  const { store, epoch, client, service, append, infos } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const appendRemote = client.append.bind(client);
  client.append = async (...args) => { await appendRemote(...args); t.mock.timers.tick(20_000); };
  for (let i = 0; i < 4; i++) append(`line ${i}`);
  await syncNow(service, epoch);
  const head = store.cognitionJournalHead(epoch);
  assert.deepEqual(infos.filter(({ event }) => event.startsWith('ov_sync_')), [
    { event: 'ov_sync_progress', epoch, syncedSeq: head - 2, throughSeq: head, remaining: 2 },
    { event: 'ov_sync_progress', epoch, syncedSeq: head, throughSeq: head, remaining: 0 },
    { event: 'ov_sync_caught_up', epoch, syncedSeq: head },
  ]);
  infos.length = 0;
  append('a short one');
  await syncNow(service, epoch);
  assert.deepEqual(infos, [], 'a sync that is quick says nothing');
});

test('commits only above the pending threshold and keeps no local commit state', async (t) => {
  const { epoch, client, service, append } = setup(t);
  append('one'); client.pending = 23_999;
  await service.checkpoint(epoch);
  assert.equal(client.commits, 0);
  append('two'); client.pending = 24_000;
  client.commitTimeout = true;
  await assert.rejects(service.checkpoint(epoch), /timeout/);
  // An unknown outcome is retried while OV still reports pending tokens.
  await service.checkpoint(epoch);
  assert.equal(client.commits, 2);
  assert.equal(client.archives, 1);
  append('three');
  await service.checkpoint(epoch);
  assert.equal(client.commits, 2);
});

test('a delivered card reaches OV once as readable assistant text, without callback or layout data', async (t) => {
  const { store, epoch, client, service } = setup(t);
  const connectors = fakeConnectors();
  const actions = new ActionService({ store, connectors, config: { profile: 'test', maxReplyChars: 1000 }, logger });
  const messageId = 'om_cardtest12345';
  store.ingest(chatEvent({ messageId, chatId: 'oc_cardtest12345' }));
  const card = { schema: '2.0', header: { title: { tag: 'plain_text', content: 'Results' } }, body: { elements: [
    { tag: 'markdown', content: 'Passed [report](https://example.org/report)' },
    { tag: 'collapsible_panel', header: { title: { tag: 'plain_text', content: 'Details' } }, elements: [
      { tag: 'table', columns: [
        { name: 'label', display_name: 'Test', data_type: 'lark_md' },
        { name: 'count', display_name: 'Failures', data_type: 'number' },
      ], rows: [{ hidden: 'private', count: 0, label: 'Assembly' }] },
    ] },
    { tag: 'button', text: { tag: 'plain_text', content: 'Run' }, value: { content: 'private' } },
  ] } };
  const reply = () => actions.call('reply_message', { message_id: messageId, decision_id: 'message:' + messageId,
    card }, { authority: 'owner' });
  await reply();
  await reply();
  assert.equal(client.commits, 0);
  client.pending = 24_000;
  await service.checkpoint(epoch);
  await service.checkpoint(epoch);
  assert.equal(client.commits, 1);
  assert.equal(connectors.calls.length, 1);
  assert.equal(client.messages.length, 2);
  const answer = client.messages[1];
  assert.equal(answer.role, 'assistant');
  assert.ok(answer.content.endsWith('[interactive card] Results ⏎ Passed [report](https://example.org/report) ⏎ Details ⏎ Test | Failures ⏎ Assembly | 0'));
  assert.doesNotMatch(answer.content, /private|collapsible_panel|data_type/);
  assert.ok(cognitionHistoryPrefix(store, epoch, store.cognitionJournalHead(epoch)).text.includes(answer.content));
  assert.equal(store.db.prepare('SELECT summary FROM outbox').get().summary, '[interactive card]');
});

test('an unsettled delivery holds the cursor but not the history', async (t) => {
  const { store, epoch, client, service, append } = setup(t);
  append('before');
  store.appendCognitionJournal({ kind: 'outbound', status: 'PENDING', text: 'in flight' });
  append('after'); client.pending = 30_000;
  await syncNow(service, epoch);
  assert.equal(client.writes, 1);
  assert.match(client.messages[0].content, /before/);
  const prefix = cognitionHistoryPrefix(store, epoch, store.cognitionJournalHead(epoch)).text;
  assert.match(prefix, /before[^]*outcome=uncertain\] in flight[^]*after/);
  await service.checkpoint(epoch);
  assert.equal(client.commits, 0);
});

test('epochs have independent remote sessions; stop prevents new work', async (t) => {
  const { store, service, epoch } = setup(t);
  await syncNow(service, epoch);
  await syncNow(service, epoch + 1);
  const [a, b] = store.db.prepare('SELECT session_id FROM ov_session_sync ORDER BY epoch').all();
  assert.notEqual(a.session_id, b.session_id);
  service.stop();
  await assert.rejects(syncNow(service, epoch), /stopping/);
});

test('OV HTTP client pins auth, disables auto commits, retains a token tail, and redacts server errors', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-http-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ url: 'https://ov.invalid', api_key: 'secret-test-key' }));
  let request;
  const client = new OVSessionClient(config, { fetch: async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ status: 'ok', result: { session_id: 'test', uri: 'viking://user/test/sessions/test' } }));
  } });
  await client.create('test');
  assert.equal(request.url, 'https://ov.invalid/api/v1/sessions');
  assert.equal(request.options.headers['X-API-Key'], 'secret-test-key');
  assert.equal(request.options.redirect, 'error');
  assert.deepEqual(JSON.parse(request.options.body).auto_commit_policy, {
    pending_token_threshold: 0, message_count_threshold: 0, idle_timeout_seconds: 0,
  });
  // Extraction never writes the agent's own soul or identity.
  assert.deepEqual(JSON.parse(request.options.body).memory_policy, { memory_types: ['profile', 'entities', 'events'] });
  await client.commit('test');
  assert.deepEqual(JSON.parse(request.options.body), {
    retention_mode: 'turn_budget', keep_recent_turn_count: 10_000, retained_message_token_budget: 24_000,
  });
  await client.commit('test', { final: true });
  assert.deepEqual(JSON.parse(request.options.body), { keep_recent_count: 0 });
  await client.context('test');
  assert.equal(request.url, 'https://ov.invalid/api/v1/sessions/test/context?token_budget=48000');
  client.fetch = async () => new Response('secret-test-key remote private content', { status: 503 });
  await assert.rejects(client.context('test'), (error) => {
    assert.equal(error.httpStatus, 503);
    assert.doesNotMatch(error.message, /secret-test-key|private content/);
    return true;
  });
});

test('archives are read, listed and searched as raw messages, never as Working Memory', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ url: 'https://ov.invalid', api_key: 'secret-test-key' }));
  const uri = 'viking://user/u/sessions/s';
  const stored = [{ role: 'user', parts: [{ type: 'text', text: 'hello' }] }, { role: 'assistant', parts: [{ type: 'text', text: 'hi' }] }];
  let content = stored.map((message) => JSON.stringify(message)).join('\n') + '\n';
  const requests = [];
  const client = new OVSessionClient(config, { fetch: async (url, init) => {
    requests.push({ url, body: init.body && JSON.parse(init.body) });
    if (url.includes('/fs/ls')) {
      return Response.json({ status: 'ok', result: [{ uri: `${uri}/history/archive_001`, isDir: true, abstract: 'Working Memory abstract' }] });
    }
    if (url.endsWith('/search/grep')) {
      return Response.json({ status: 'ok', result: { matches: [
        { uri: `${uri}/history/archive_001/messages.jsonl`, line: 3, content: 'hello',
          before_context: [{ line: 1, content: '{"message_kind":"checkpoint"}' }, { line: 2, content: 'before' }],
          after_context: [{ line: 4, content: 'after' }, { line: 5, content: '{"message_kind":"checkpoint"}' }] },
        { uri: `${uri}/history/archive_001/.overview.md`, line: 3, content: 'hello, summarized' },
        { uri: `${uri}/messages.jsonl`, line: 2, content: 'hello again' },
        { uri: `${uri}/messages.jsonl`, line: 3, content: '{"message_kind":"checkpoint"}' },
        { uri: `${uri}/tools/messages.jsonl`, line: 4, content: 'tool result' },
        { uri: `${uri}2/messages.jsonl`, line: 5, content: 'another session' },
      ] } });
    }
    return Response.json({ status: 'ok', result: content });
  } });
  // OV up to v0.4.23 answers 404 for an archive without Working Memory, so storage is read directly.
  assert.deepEqual(await client.archive(uri, 'archive_002'), { archive_id: 'archive_002', messages: stored });
  assert.deepEqual(requests.map(({ url }) => url),
    [`https://ov.invalid/api/v1/content/read?uri=${encodeURIComponent(`${uri}/history/archive_002/messages.jsonl`)}&offset=0&limit=-1&raw=true`]);
  assert.deepEqual(await client.archives(uri), [{ uri: `${uri}/history/archive_001`, isDir: true }]);
  assert.deepEqual(await client.grep(uri, 'hello'), { truncated: false, matches: [
    { uri: `${uri}/history/archive_001/messages.jsonl`, line: 3, content: 'hello',
      before_context: [{ line: 2, content: 'before' }], after_context: [{ line: 4, content: 'after' }] },
    { uri: `${uri}/messages.jsonl`, line: 2, content: 'hello again' },
  ] });
  assert.deepEqual(requests.at(-1).body, { uri, pattern: 'hello', case_insensitive: true, node_limit: 256, before_context: 2, after_context: 2 });
  content = 'private {not json';
  await assert.rejects(client.archive(uri, 'archive_002'), (error) => {
    assert.match(error.message, /malformed/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

test('an OV outage costs no history, keeps the uncertain write, and recovers without a duplicate', async (t) => {
  const { service, store, client, epoch, append } = setup(t);
  append('before outage');
  await syncNow(service, epoch);
  const appendRemote = client.append.bind(client);
  client.append = async (...args) => {
    await appendRemote(...args);
    throw new OVUnavailableError('timeout');
  };
  append('accepted remotely but timed out');
  await assert.rejects(syncNow(service, epoch), /timeout/);
  const pending = store.db.prepare('SELECT pending_seq FROM ov_session_sync').get().pending_seq;
  assert.ok(pending);
  const readRemote = client.read.bind(client);
  client.read = async () => { throw new OVUnavailableError('offline'); };
  // The history needs nothing from OV.
  assert.match(cognitionHistoryPrefix(store, epoch, pending).text, /before outage[^]*accepted remotely/);
  await assert.rejects(service.checkpoint(epoch), /offline/);
  assert.equal(store.db.prepare('SELECT pending_seq FROM ov_session_sync').get().pending_seq, pending);
  client.append = appendRemote;
  client.read = readRemote;
  await service.checkpoint(epoch);
  assert.equal(client.writes, 2, 'the source found in OV is not appended again');
  assert.equal(store.db.prepare('SELECT synced_seq FROM ov_session_sync').get().synced_seq, pending);
});
