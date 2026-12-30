// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Store } from '../src/store.mjs';
import { removeTempDir } from './safe-rm.mjs';

const receipt = { ref: 'occurrence', named: false, target: 'target', binding: 'binding' };
function reserve(store, key, fields = {}) {
  return store.reserveOutbox({ connector: 'test', action: 'message.send', caller: 'agent',
    idempotencyKey: key, payload: { text: 'Result' }, timerResult: receipt, ...fields });
}

function open(t, file = ':memory:') {
  const store = new Store(file, {});
  t.after(() => store.close());
  return store;
}

it('reserves a final result atomically, including the callback and journal', (t) => {
  const store = open(t);
  const db = store.db;
  const onReserve = () => store.setSetting('bound', 'yes');
  db.exec(`CREATE TRIGGER skip_result BEFORE INSERT ON timer_results BEGIN SELECT RAISE(IGNORE); END`);
  assert.throws(() => reserve(store, 'one', { onReserve }), /reservation/);
  assert.equal(store.getSetting('bound'), null);
  for (const table of ['activities', 'cognition_journal', 'outbox', 'timer_results']) {
    assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
  }
  db.exec('DROP TRIGGER skip_result');
  const first = reserve(store, 'one');
  assert.equal(store.timerResult(receipt.ref).status, 'PENDING');
  assert.throws(() => reserve(store, 'two', { onReserve, connector: 'other' }), /reservation/);
  assert.equal(store.getSetting('bound'), null);
  store.settleOutbox(first.id, 'SENT');
  assert.equal(reserve(store, 'one').claimed, false);
  assert.deepEqual(store.timerResult(receipt.ref).receipt, receipt);
  assert.equal(db.prepare('SELECT count(*) n FROM outbox').get().n, 1);
});

it('allows a definite rejection and only an identical provider-safe retry of an unnamed result', (t) => {
  const store = open(t);
  store.settleOutbox(reserve(store, 'rejected').id, 'FAILED');
  assert.equal(store.timerResult(receipt.ref), undefined);
  const { id } = reserve(store, 'one');
  store.settleOutbox(id, 'UNCERTAIN');
  for (const fields of [{ timerResult: null }, { timerResult: { ...receipt, ref: 'other' } },
    { timerResult: { ...receipt, binding: 'other' } }, { payload: { text: 'Changed' } }]) {
    assert.equal(reserve(store, 'one', { retryUncertain: true, ...fields }).claimed, false);
  }
  assert.equal(reserve(store, 'one', { retryUncertain: true }).attempt, 2);
  store.settleOutbox(id, 'SENT');
  assert.equal(store.timerResult(receipt.ref).id, id);
  assert.equal(store.timerResult(receipt.ref).status, 'SENT');
});

it('imports legacy queued evidence once and holds missing and conflicting outcomes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'timer-results-'));
  const file = path.join(dir, 'old.sqlite');
  const old = new Store(file, {});
  for (const ref of ['sent', 'uncertain', 'conflict', 'missing', 'broken']) {
    const { id } = reserve(old, ref, { timerResult: { ...receipt, ref } });
    if (ref !== 'uncertain') old.settleOutbox(id, 'SENT');
    if (ref === 'missing') old.db.prepare('DELETE FROM outbox WHERE id = ?').run(id);
    if (ref === 'broken') old.db.prepare("UPDATE activities SET detail_json = '{' WHERE outbox_id = ?").run(id);
  }
  const other = reserve(old, 'other', { timerResult: null });
  old.recordActivity({ eventKey: `timer-final:conflict:${other.id}:1:queued`, outboxId: other.id,
    kind: 'delivery.queued', metadata: { timerResult: { ...receipt, ref: 'conflict' } } });
  old.db.exec('DROP TABLE timer_results');
  old.close();
  const store = open(t, file);
  t.after(() => removeTempDir(dir));
  assert.equal(store.timerResult('sent').status, 'SENT');
  assert.equal(store.timerResult('uncertain').status, 'UNCERTAIN');
  for (const ref of ['conflict', 'missing', 'broken']) {
    assert.equal(store.timerResult(ref).status, null);
    assert.throws(() => reserve(store, 'changed', { timerResult: { ...receipt, ref } }), /reservation/);
  }
  store.db.exec("CREATE TRIGGER no_reimport BEFORE INSERT ON timer_results BEGIN SELECT RAISE(ABORT, 'reimport'); END");
  store.migrate();
  store.db.exec("DELETE FROM activities WHERE event_key LIKE 'timer-final:sent:%'");
  assert.equal(store.timerResult('sent').status, null);
});

it('does not reserve an occurrence for an interim message or an earlier numbered part', (t) => {
  const store = open(t);
  const metadata = { reportPart: { index: 1, total: 2 } };
  assert.throws(() => reserve(store, 'first', { metadata }), /final part/);
  assert.throws(() => reserve(store, 'notice', { metadata: { interim: true } }), /final part/);
  store.settleOutbox(reserve(store, 'first', { metadata, timerResult: null }).id, 'SENT');
  assert.equal(store.timerResult(receipt.ref), undefined);
  const last = reserve(store, 'last', { metadata: { reportPart: { index: 2, total: 2 } } });
  assert.equal(store.timerResult(receipt.ref).id, last.id);
});

it('rejects an altered proof before commit and blocks a later loss of evidence', (t) => {
  const store = open(t);
  store.db.exec(`CREATE TRIGGER corrupt AFTER INSERT ON activities WHEN NEW.kind = 'delivery.queued'
    BEGIN UPDATE activities SET detail_json = '{}' WHERE id = NEW.id; END`);
  assert.throws(() => reserve(store, 'one'), /reservation/);
  assert.equal(store.timerResult(receipt.ref), undefined);
  store.db.exec('DROP TRIGGER corrupt');
  const { id } = reserve(store, 'one');
  store.settleOutbox(id, 'SENT');
  store.db.exec("UPDATE activities SET detail_json = json_set(detail_json, '$.timerResult.binding', 'foreign') WHERE kind = 'delivery.queued'");
  assert.equal(store.timerResult(receipt.ref).status, null);
  assert.throws(() => reserve(store, 'changed'), /reservation/);
});

it('looks up the occurrence, outbox and audit evidence by equality before and after ANALYZE', (t) => {
  const store = open(t);
  const db = store.db;
  const prepare = db.prepare.bind(db);
  let sql;
  t.mock.method(db, 'prepare', (query) => {
    if (query.includes('FROM timer_results t ')) sql = query;
    return prepare(query);
  });
  for (let i = 0; i < 64; i++) {
    const { id } = reserve(store, String(i), { timerResult: { ...receipt, ref: `run-${i}` } });
    store.settleOutbox(id, 'SENT');
  }
  for (const analyzed of [false, true]) {
    if (analyzed) db.exec('ANALYZE');
    assert.equal(store.timerResult('other'), undefined);
    assert.equal(store.timerResult('run-1').status, 'SENT');
    const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all('other').map(row => row.detail).join('\n');
    assert.match(plan, /SEARCH .*ref=\?/);
    assert.doesNotMatch(plan, /SCAN |TEMP B-TREE|activities_kind/);
  }
});
