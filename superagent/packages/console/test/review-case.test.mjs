// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ACTIVITY_METADATA_TEXT_LIMIT } from '../../daemon/src/activity.mjs';
import { readReviewCase } from '../src/console/review-cases.mjs';

test('a review attributes a terminal tool only to the input it explicitly settled', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'review-case-'));
  t.after(() => rmSync(dataDir, {recursive:true, force:true}));
  const db = new DatabaseSync(join(dataDir, 'superagent.sqlite3'));
  db.exec(`
    CREATE TABLE connector_events(seq INTEGER PRIMARY KEY, event_id TEXT, connector_instance TEXT, received_at_ms INTEGER, content TEXT);
    CREATE TABLE activities(id INTEGER PRIMARY KEY, kind TEXT, inbound_seq INTEGER, occurred_at_ms INTEGER, detail_json TEXT, turn_id TEXT);
    CREATE TABLE decisions(seq INTEGER, event_id TEXT, connector_instance TEXT, outcome TEXT, decided_at_ms INTEGER, covered_by TEXT);
    CREATE TABLE outbox(id INTEGER PRIMARY KEY, inbound_seq INTEGER);
  `);
  const cases = [
    ['silent', 'e1', null, true],
    ['silent', 'other-input', null, false],
    ['silent', 'e3', 'other-input', false],
    [null, 'e4', null, false],
    ['silent', 'e5', null, true],
  ];
  for (const [i, [outcome, target, coveredBy]] of cases.entries()) {
    const seq = i + 1;
    const id = 'e' + seq;
    db.prepare('INSERT INTO connector_events VALUES (?,?,?,?,?)').run(seq, id, 'lark', 10, 'message');
    if (outcome) db.prepare('INSERT INTO decisions VALUES (?,?,?,?,?,?)').run(seq, id, 'lark', outcome, 30, coveredBy);
    db.prepare('INSERT INTO activities VALUES (?,?,?,?,?,?)').run(seq, 'agent.tool_called', seq, seq === 5 ? 32 : 20,
      JSON.stringify({ toolId:'call-' + seq, toolName: outcome ? 'stay_silent' : 'reply_message', input: JSON.stringify({ decision_id:target }) }), null);
  }
  db.prepare('INSERT INTO activities VALUES (?,?,?,?,?,?)').run(6, 'agent.turn_started', 99, 15,
    JSON.stringify({inboundSeqs:[99, 2], input:'shared input'}), 'batch');
  db.exec("ALTER TABLE activities ADD COLUMN status TEXT");
  db.prepare("INSERT INTO activities VALUES (7,'agent.tool',5,33,?,NULL,'COMPLETED')").run(
    JSON.stringify({toolId:'call-5', toolName:'stay_silent', output:'ok'}));
  db.close();
  for (const [i, [outcome, , , exact]] of cases.entries()) {
    const result = readReviewCase({ id:'primary', dataDir }, { seq:i+1 });
    assert.equal(result.caseId, `primary:${i+1}:decision:-:-`);
    assert.equal(result.coverage.exactAction, exact);
    assert.equal(result.decisionPoint.timestampSource, exact && i !== 4 ? 'tool_call' : outcome ? 'ledger' : 'ingress');
    assert.equal(result.coverage.runtimeInputExcerpt, i === 1);
    if (i === 1) assert.equal(result.decisionPoint.turnId, 'batch');
    assert.equal(result.router.actionEvidence.length, i === 4 ? 2 : 1);
  }
});

test('a late routing receipt identifies the Worker while keeping the earlier evidence boundary', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'review-routing-'));
  t.after(() => rmSync(dataDir, { recursive:true, force:true }));
  const db = new DatabaseSync(join(dataDir, 'superagent.sqlite3'));
  db.exec(`
    CREATE TABLE connector_events(seq PRIMARY KEY, event_id, connector_instance, received_at_ms, content);
    CREATE TABLE activities(id INTEGER PRIMARY KEY, kind, inbound_seq, occurred_at_ms, detail_json, turn_id, status);
    CREATE TABLE decisions(seq, event_id, connector_instance, outcome, decided_at_ms, covered_by);
    CREATE TABLE tasks(id, title, runtime, origin_seq, created_at_ms, native_session, note, leads, status, round);
    CREATE TABLE task_rounds(task_id, round, origin_seq, opened_at_ms, ended_at_ms, outcome);
    CREATE TABLE task_inputs(id, task_id, round, seq, role, text, created_at_ms, delivered_at_ms, handed_back_at_ms);
    CREATE TABLE task_reports(id, task_id, round, state, summary, draft, question, created_at_ms, relayed_at_ms);
    CREATE TABLE task_report_deliveries(report_id, outbox_id, settled_at_ms, settled_by);
    CREATE TABLE outbox(id, inbound_seq, status, remote_message_id);
    INSERT INTO connector_events VALUES (1,'e1','lark',10,'message');
    INSERT INTO tasks(id, origin_seq, round, created_at_ms) VALUES ('t44',1,1,30);
  `);
  const insert = db.prepare("INSERT INTO activities(kind,inbound_seq,occurred_at_ms,detail_json,turn_id,status) VALUES (?,1,?,?,'turn',?)");
  const event = (kind, at, detail, status = null) => insert.run(kind, at, JSON.stringify(detail), status);
  const storedInput = 'Bearer '.padEnd(ACTIVITY_METADATA_TEXT_LIMIT, 'x') + '…';
  event('agent.turn_started', 20, { input:storedInput });
  event('agent.steered', 24, { input:'short message…' });
  event('agent.steered', 35, { input:'after' });
  db.prepare("INSERT INTO decisions VALUES (1,'e1','lark','delivered',60,NULL)").run();
  const reply = { toolId:'reply', toolName:'reply_message' };
  event('agent.tool_called', 55, { ...reply, input:'{"decision_id":"e1"}' });
  event('agent.tool', 56, { ...reply, output:'Sent' }, 'COMPLETED');
  for (const [toolId, output, status] of [
    ['unrelated', 'Created t45: follow up on t44', 'COMPLETED'],
    ['failed', 'Created t44: reply', 'FAILED'],
    ['success', 'Created t44: do work', 'COMPLETED'],
  ]) {
    event('agent.tool_called', 46, {toolId, toolName:'task_create', input:JSON.stringify({ trigger_ids:['e1'] })});
    event('agent.tool', 47, {toolId, toolName:'task_create', output}, status);
  }
  for (const [seq, relation, round, response, confirmed] of [
    [2, 'route', 1, 'Routed 1 input(s) to t44 as owner; status running.', true],
    [3, 'reopen', 2, 'Reopened t44 for round 2: working.', true],
    [4, 'reopen', 3, 'Reopened t44 for round 2: prior round.', false],
  ]) {
    const eventId = 'e' + seq;
    db.prepare('INSERT INTO connector_events VALUES (?,?,?,?,?)').run(seq, eventId, 'lark', 10, 'message');
    if (relation === 'reopen') {
      db.prepare("INSERT INTO task_rounds(task_id,round,origin_seq,opened_at_ms) VALUES ('t44',?,?,30)").run(round, seq);
    }
    db.prepare("INSERT INTO task_inputs(task_id,round,seq,created_at_ms) VALUES ('t44',?,?,30)").run(round, seq);
    const add = db.prepare("INSERT INTO activities(kind,inbound_seq,occurred_at_ms,detail_json,turn_id,status) VALUES (?,?,46,?,'turn',?)");
    const call = {toolName:'task_route', toolId:'route-' + seq};
    add.run('agent.tool_called', seq, JSON.stringify({...call, input:JSON.stringify({task_id:'t44', trigger_ids:[eventId]})}), null);
    add.run('agent.tool', seq, JSON.stringify({...call, output:response}), 'COMPLETED');
    const review = readReviewCase({id:'primary',dataDir}, {seq});
    assert.equal(review.coverage.exactAction, confirmed);
    assert.equal(review.decisionPoint.ts, 30);
  }
  db.close();
  const result = readReviewCase({ id:'primary', dataDir }, { seq:1 });
  assert.equal(result.caseId, 'primary:1:routing:t44:1');
  assert.equal(result.decisionPoint.tool?.toolId, 'success');
  assert.equal(result.decisionPoint.ts, 30);
  assert.equal(result.decisionPoint.timestampSource, 'task_link');
  assert.deepEqual(result.decisionPoint.ledger, { outcome:'delivered', at:60, coveredBy:null });
  assert.ok(result.router.actionEvidence.some((record) => record.toolId === 'reply'));
  assert.deepEqual(result.router.observed.map((record) => record.input), [
    { text: 'Bearer [REDACTED]…', clipped: true },
    { text: 'short message…', clipped: false },
  ]);
  assert.equal(result.coverage.promptClipped, true);
});
