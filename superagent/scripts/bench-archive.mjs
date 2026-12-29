// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Local replay only. No daemon, connectors, model, or external requests.
// The archive export omits PK/unique constraints; restore production tables
// and indexes rather than benchmarking the exporter's simplified schema.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeEvent } from '../packages/daemon/src/event.mjs';
import { Harness } from '../packages/daemon/src/harness.mjs';
import { Store } from '../packages/daemon/src/store.mjs';
import { OVSessionContext } from '../packages/daemon/src/ov-session-context.mjs';
import { TaskManager } from '../packages/daemon/src/tasks.mjs';
import { MessageInbox } from '../packages/daemon/src/inbox.mjs';
import { resolveReplyTarget, scopeContext } from '../packages/daemon/src/runtime-input.mjs';
import { readActivity } from '../packages/console/src/console/activity.mjs';
import { readConversation } from '../packages/console/src/console/conversation.mjs';
import { readReviewCase, readReviewFlow, readReviewInbox } from '../packages/console/src/console/review-cases.mjs';

const [archive, size = '101', suite = 'all'] = process.argv.slice(2);
const runs = Number(size);
assert.ok(archive && Number.isSafeInteger(runs) && runs > 0
  && ['all', 'router', 'tasks', 'ov', 'console', 'inbox', 'p2p', 'ingest'].includes(suite),
  'Usage: node scripts/bench-archive.mjs <archive> [samples] [all|router|tasks|ov|console|inbox|p2p|ingest]');
const selected = name => suite === 'all' || suite === name;
const source = path.join(archive, 'index', 'superagent.sqlite3');
const { cutoff_ms: cutoff, window_start_ms: start } = JSON.parse(fs.readFileSync(path.join(archive, 'raw', 'manifest.json')));
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsa-replay-'));
const agent = { dataDir, id: 'archive', sessionEnv: { HOME: dataDir } };
const logger = { info() {}, warn() { throw new Error('unexpected OV operation'); } };
const file = path.join(dataDir, 'superagent.sqlite3');
// The temporary ledger contains private evidence. Clean it on interruption too.
const cleanup = () => fs.rmSync(dataDir, { recursive: true, force: true });
process.once('exit', cleanup);
process.once('SIGTERM', () => process.exit(143));
process.once('SIGINT', () => process.exit(130));
const store = new Store(file, logger);
const { db } = store;

const accepted = `FROM connector_events WHERE status='DONE' AND kind='message.created'
  AND received_at_ms BETWEEN ? AND ? AND chat_id IS NOT NULL ORDER BY seq`;

// Separate write test. Start with an empty ledger, preserving one durable
// transaction per event, original order and receipt times. No warmup writes.
function ingestCases() {
  const snapshot = new DatabaseSync(source, { readOnly: true });
  const times = [];
  const digest = createHash('sha256');
  try {
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
    const events = snapshot.prepare(`SELECT event_json,received_at_ms ${accepted} LIMIT ?`);
    for (const row of events.iterate(start, cutoff, runs)) {
      const event = normalizeEvent(JSON.parse(row.event_json));
      const t = performance.now();
      const result = store.ingest(event, null, row.received_at_ms);
      times.push(performance.now() - t);
      assert.equal(result.inserted, true);
      digest.update(JSON.stringify(result) + '\n');
    }
  } finally {
    snapshot.close();
  }
  assert.ok(times.length);
  for (const table of ['connector_events', 'activities', 'cognition_journal']) {
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, times.length);
  }
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  printTimings('ingest', times, digest, { node: process.version, bytes: fs.statSync(file).size });
}

function restore() {
  const runtime = { snapshot: () => ({ work: { turnInProgress: false } }) };
  const inbox = new MessageInbox({ db, runtime, capabilities: () => ({ agentTools: 'core' }) });
  const tasks = new TaskManager({ db, inbox, executor: {}, config: {}, now: () => cutoff });
  const mirror = new OVSessionContext(store, {}, logger);
  const copy = path.join(dataDir, 'export.sqlite3');
  fs.copyFileSync(source, copy, fs.constants.COPYFILE_FICLONE);
  db.prepare('ATTACH DATABASE ? AS snapshot').run(copy);
  const counts = {};
  store.transaction(() => {
    for (const table of ['conversations', 'connector_events', 'outbox', 'decisions', 'activities', 'chat_sources',
      'cognition_journal', 'ov_session_sync', 'tasks', 'task_rounds', 'task_inputs', 'task_reports',
      'task_report_deliveries', 'task_handovers', 'inbox_pending']) {
      const original = new Set(db.prepare(`PRAGMA snapshot.table_info(${table})`).all().map(c => c.name));
      const columns = db.prepare(`PRAGMA main.table_info(${table})`).all().map(c => c.name)
        .filter(name => original.has(name)).join(',');
      const inserted = db.prepare(`INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM snapshot.${table}`).run();
      counts[table] = inserted.changes;
      assert.equal(inserted.changes, db.prepare(`SELECT count(*) n FROM snapshot.${table}`).get().n);
    }
  });
  db.exec('DETACH DATABASE snapshot; PRAGMA wal_checkpoint(TRUNCATE)');
  fs.unlinkSync(copy);
  const latest = db.prepare('SELECT epoch,identity FROM ov_session_sync ORDER BY epoch DESC LIMIT 1').get();
  if (selected('ov')) assert.ok(latest, 'The idle checkpoint requires a settled OV session');
  if (latest) {
    store.setMetaStatement.run('global_cognition_epoch', String(latest.epoch));
    mirror.identity = latest.identity;
    mirror.firstEpoch = latest.epoch;
    mirror.checked.set(latest.epoch, store.cognitionJournalHead(latest.epoch));
  }
  console.log(JSON.stringify({ node: process.version, counts, bytes: fs.statSync(file).size, start, cutoff }));
  return { mirror, tasks, runtime, inbox };
}

// Stratified by position in receive order. Digest every returned view in
// memory for paired comparison; never log a message, identity or task body.
async function measure(name, pool, run) {
  const n = Math.min(runs, pool.length);
  assert.ok(n > 0, name);
  const digest = createHash('sha256');
  const times = [];
  await run(pool[0]);
  for (let i = 0; i < n; i++) {
    const item = pool[Math.floor((i + .5) * pool.length / n)];
    const t = performance.now();
    const result = await run(item);
    times.push(performance.now() - t);
    digest.update(JSON.stringify(result ?? null) + '\n');
  }
  printTimings(name, times, digest, { pool: pool.length });
}

function printTimings(name, times, digest, details = {}) {
  times.sort((a, b) => a - b);
  const n = times.length;
  const quantile = p => +times[Math.ceil(p * n) - 1].toFixed(4);
  console.log(JSON.stringify({ name, ...details, n, p50: quantile(.5), p95: quantile(.95), p99: quantile(.99),
    mean: +(times.reduce((a, b) => a + b) / n).toFixed(4), digest: digest?.digest('hex') }));
}

async function routerCases(events) {
  const groups = events.filter(e => e.chatType === 'group');
  const quotes = events.filter(e => e.parentId && e.parentId !== e.threadRootId && e.parentId !== e.messageId);
  const quotedBot = quotes.filter(e => store.deliveredMessage(e.parentId, e.connectorInstance));
  await measure('quote', quotes, e => resolveReplyTarget(store, e));
  await measure('botQuote', quotedBot, e => resolveReplyTarget(store, e));
  await measure('groupWait', groups, e => store.waitingListen(e.scopeKey, e.seq));
  await measure('groupContext', groups, e => scopeContext(store, e, e.seq));
}

async function consoleCases(events) {
  await measure('focus', events, e => readActivity(agent, { seq: e.seq }));
  await measure('reviewCase', events, e => readReviewCase(agent, { seq: e.seq }));
  await measure('reviewInbox', events, e => readReviewInbox(agent, {
    connector: e.connectorInstance, chat: e.chatId, thread: e.threadId ?? null, before: e.seq + 1,
  }));
  await measure('reviewFlow', events, e => readReviewFlow(agent, {
    connector: e.connectorInstance, chat: e.chatId, thread: e.threadId ?? null, main: !e.threadId,
  }));
  // The default Router review refresh asks for both the current chat
  // (including its threads) and the directory. Both readers are synchronous.
  await measure('reviewRefresh', events, e => ({
    flow: readReviewFlow(agent, { connector: e.connectorInstance, chat: e.chatId, main: false }),
    directory: readReviewInbox(agent),
  }));
  // Use genuine directory cursors. Derive them independently of either
  // reader implementation and visit each page at most once per run.
  const pageSize = readReviewInbox(agent).scopes.length;
  assert.ok(pageSize > 0);
  const scopes = db.prepare(`SELECT MAX(seq) AS newest FROM connector_events
    WHERE kind='message.created' AND chat_id IS NOT NULL AND chat_id!=''
    GROUP BY connector_instance,chat_id,NULLIF(thread_id,'') ORDER BY newest DESC`).all();
  const cursors = scopes.filter((_, i) => i % pageSize === 0)
    .map((_, i) => i === 0 ? null : scopes[i * pageSize - 1].newest);
  await measure('reviewScopes', cursors, before => readReviewInbox(agent, { before }));
  const pages = db.prepare("SELECT id FROM activities WHERE kind='message.received' ORDER BY id").all();
  await measure('conversation', pages, e => readConversation(agent, { before: e.id }));
}

async function inboxCases(events, tasks, runtime, inbox) {
  // Already accepted events, with the task catalog frozen at the archive
  // cutoff. Identity/mention settings are not exported. No synthetic owner,
  // external recall or model response. Keep the real inbox and burst timer.
  const harness = new Harness({ store, logger, runtime, config: {}, inbox,
    taskHint: (event, options) => tasks.hintFor(event, options) });
  const admitted = [];
  await measure('toSubmit', events, async e => {
    const start = performance.now();
    const batch = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('submit timeout')), 10000);
      runtime.submit = items => { clearTimeout(timer); resolve(items); return { accepted: true }; };
      harness.deliver(e, e, harness.facts(e)).then(() => admitted.push(performance.now() - start),
        error => { clearTimeout(timer); reject(error); });
    });
    assert.equal(batch.length, 1);
    assert.equal(batch[0].seq, e.seq);
    return batch;
  });
  admitted.shift(); // warmup
  assert.equal(admitted.length, Math.min(runs, events.length));
  printTimings('toInbox', admitted);
  // While the runtime works, the same scheduler persists inputs for the
  // next message_check. Do not flush, skip the batching timer or call wake.
  runtime.snapshot = () => ({ work: { turnInProgress: true } });
  await measure('busyInbox', events, async e => {
    await harness.deliver(e, e, harness.facts(e));
    const item = inbox.entries.at(-1).item;
    assert.equal(item.seq, e.seq);
    return item;
  });
  harness.stop();
}

async function replay() {
  const { mirror, tasks, runtime, inbox } = restore();
  const rows = db.prepare(`SELECT seq ${accepted}`).all(start, cutoff);
  const events = rows.map(({ seq }) => store.inboundBySeq(seq));
  assert.ok(events.length > 0, 'No accepted chat messages in this window');
  if (selected('ov')) {
    const epoch = store.getCognitionState().epoch;
    await measure('idleCheckpoint', events, () => mirror.checkpoint(epoch));
  }
  mirror.stop();
  if (selected('router')) await routerCases(events);
  if (selected('console')) await consoleCases(events);
  if (selected('tasks')) {
    await measure('taskHint', events, e => tasks.hintFor(e, {}));
    await measure('taskHintOwner', events, e => tasks.hintFor(e, { owner: true }));
    const linked = db.prepare('SELECT COUNT(*) n FROM task_rounds WHERE origin_thread IS NOT NULL').get().n;
    console.log(JSON.stringify({ linkedRounds: linked }));
  }
  if (selected('inbox')) await inboxCases(events, tasks, runtime, inbox);
  if (suite === 'p2p') await inboxCases(events.filter(e => e.chatType === 'p2p'), tasks, runtime, inbox);
}

try {
  if (suite === 'ingest') ingestCases();
  else await replay();
} finally {
  store.close();
  cleanup();
  process.off('exit', cleanup);
}
