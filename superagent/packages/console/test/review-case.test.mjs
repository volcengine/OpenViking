// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ACTIVITY_METADATA_TEXT_LIMIT } from '../../daemon/src/activity.mjs';
import { filteredReactionHint, previousReactionTarget, reviewToolTrace } from '../console/review-cases.js';
import { readReviewCase } from '../src/console/review-cases.mjs';

test('a review attributes a terminal tool only to the input it explicitly settled', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'review-case-'));
  t.after(() => rmSync(dataDir, {recursive:true, force:true}));
  const db = new DatabaseSync(join(dataDir, 'superagent.sqlite3'));
  db.exec(`
    CREATE TABLE connector_events(seq INTEGER PRIMARY KEY, event_id TEXT, connector_instance TEXT, received_at_ms INTEGER, content TEXT);
    CREATE TABLE activities(id INTEGER PRIMARY KEY, kind TEXT, inbound_seq INTEGER, occurred_at_ms INTEGER, detail_json TEXT, turn_id TEXT);
    CREATE TABLE decisions(seq INTEGER, event_id TEXT, connector_instance TEXT, outcome TEXT, decided_at_ms INTEGER, covered_by TEXT);
    CREATE TABLE outbox(id INTEGER PRIMARY KEY, inbound_seq INTEGER, status TEXT, remote_message_id TEXT);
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
  event('agent.steered', 23, { input:'short message…' });
  const longInput = 'a'.repeat(13000) + 'sender preference';
  event('agent.steered', 24, { input:longInput });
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
    assert.equal(review.targets[0].inputs[0].seenAt, null, 'legacy task input has no observed receipt time');
  }
  db.exec(`
    ALTER TABLE task_inputs ADD COLUMN seen_at_ms INTEGER;
    UPDATE task_inputs SET seen_at_ms=32, delivered_at_ms=48 WHERE seq=3;
    UPDATE task_rounds SET outcome='done', ended_at_ms=49 WHERE origin_seq=3;
  `);
  db.close();
  const { targets: [reopened] } = readReviewCase({ id:'primary', dataDir }, { seq:3 });
  assert.equal(reopened.inputs[0].seenAt, 32);
  assert.equal(reopened.inputs[0].deliveredAt, 48);
  assert.equal(reopened.endedAt, 49);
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
    { text: longInput, clipped: false },
  ]);
  assert.equal(result.coverage.promptClipped, true);
});

test('a steered turn pairs tool results across inputs and attributes routing by explicit triggers', () => {
  const event = (id, kind, inboundSeq, detail = {}) => ({ id, kind: 'agent.' + kind, inboundSeq, detail });
  const tool = (toolId, input = null) => ({ toolId, toolName: 'mcp__agent__task_route', input });
  const rows = [
    event(1, 'tool_called', 7, tool('a', '{"trigger_ids":["a"]}')),
    event(2, 'steered', 8),
    event(3, 'tool_completed', 8, tool('a')),
    event(4, 'thinking', 8, { thinking: 'recorded' }),
    event(5, 'tool_called', 8, tool('b', { trigger_ids: ['a', 'b'] })),
    event(6, 'tool_called', 7, tool('c', { trigger_ids: ['b'] })),
    event(7, 'turn_completed', 8),
    event(8, 'tool_completed', 8, tool('b')),
  ];
  const direct = new Map([[1, { id: 1 }], [6, { id: 6 }]]);
  const calls = reviewToolTrace(rows, { eventId: 'a' }, direct);
  assert.equal(calls.get(1).receipt.id, 3);
  assert.equal(calls.get(1).thinking, null);
  assert.equal(calls.get(5).thinking, 4);
  assert.equal(calls.get(5).receipt, undefined);
  assert.equal(calls.get(6), null);
});

test('filtered Lark reactions only identify a source message when its ID and connector match', () => {
  const scope = { source: 'lark', connector: 'account-1', chatId: 'group' };
  const result = { scope, anchor: { seq: 5, parentId: 'message', messageType: 'reaction', filterReason: 'unsupported_message_type' } };
  const previous = { scope, anchor: { seq: 4, source: 'connector_events', messageId: 'message', messageType: 'text', senderType: 'user' } };
  assert.ok(filteredReactionHint(result.anchor, scope.source));
  assert.equal(filteredReactionHint({ ...result.anchor, filterReason: null }, scope.source), null);
  assert.equal(filteredReactionHint(result.anchor, 'other'), null);
  assert.equal(previousReactionTarget(result, previous), 4);
  assert.equal(previousReactionTarget(result, { ...previous, scope: { ...scope, connector: 'account-2' } }), null);
  assert.equal(previousReactionTarget(result, { ...previous, anchor: { ...previous.anchor, messageId: 'unrelated' } }), null);
});

test('compact task, chats, and messages tools are attributed in review cases', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'review-case-compact-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dataDir, 'superagent.sqlite3'));
  db.exec(`
    CREATE TABLE connector_events(seq INTEGER PRIMARY KEY, event_id TEXT, connector_instance TEXT, received_at_ms INTEGER, content TEXT);
    CREATE TABLE activities(id INTEGER PRIMARY KEY, kind TEXT, inbound_seq INTEGER, occurred_at_ms INTEGER, detail_json TEXT, turn_id TEXT, status TEXT);
    CREATE TABLE decisions(seq INTEGER, event_id TEXT, connector_instance TEXT, outcome TEXT, decided_at_ms INTEGER, covered_by TEXT);
    CREATE TABLE outbox(id INTEGER PRIMARY KEY, inbound_seq INTEGER, status TEXT, remote_message_id TEXT);
    CREATE TABLE tasks(id TEXT, title TEXT, runtime TEXT, origin_seq INTEGER, created_at_ms INTEGER, native_session TEXT, note TEXT, leads TEXT, status TEXT, round INTEGER);
    CREATE TABLE task_rounds(task_id TEXT, round INTEGER, origin_seq INTEGER, opened_at_ms INTEGER, ended_at_ms INTEGER, outcome TEXT);
    CREATE TABLE task_inputs(id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, round INTEGER, seq INTEGER, role TEXT, text TEXT, created_at_ms INTEGER, delivered_at_ms INTEGER, handed_back_at_ms INTEGER);
    CREATE TABLE task_reports(id INTEGER PRIMARY KEY, task_id TEXT, round INTEGER, state TEXT, summary TEXT, draft TEXT, question TEXT, created_at_ms INTEGER, relayed_at_ms INTEGER);
    CREATE TABLE task_report_deliveries(report_id INTEGER, outbox_id INTEGER, settled_at_ms INTEGER, settled_by TEXT);
    INSERT INTO connector_events VALUES (1, 'e1', 'lark', 10, 'create compact'), (2, 'e2', 'lark', 20, 'route compact');
    INSERT INTO tasks VALUES ('t50', 'compact work', 'codex', 1, 30, NULL, 'note', NULL, 'running', 1);
    INSERT INTO task_rounds VALUES ('t50', 1, 1, 30, NULL, NULL);
    INSERT INTO task_inputs(task_id, round, seq, role, text, created_at_ms) VALUES ('t50', 1, 1, 'owner', 'create compact', 30), ('t50', 1, 2, 'owner', 'route compact', 40);
  `);
  const add = db.prepare('INSERT INTO activities(kind,inbound_seq,occurred_at_ms,detail_json,turn_id,status) VALUES (?,?,?,?,?,?)');
  add.run('agent.tool_completed', 1, 15, JSON.stringify({ toolId: 'ctx1', toolName: 'messages', output: 'history' }), 'turn1', 'COMPLETED');
  add.run('agent.tool_completed', 1, 16, JSON.stringify({ toolId: 'ctx2', toolName: 'chats', output: 'chat list' }), 'turn1', 'COMPLETED');
  for (const name of ['list_chats','list_chat_members']) {
    add.run('agent.tool_completed', 1, 17, JSON.stringify({ toolId:name, toolName:name, output:'chat' }), 'turn1', 'COMPLETED');
  }
  add.run('agent.tool_called', 1, 25, JSON.stringify({ toolId: 'c1', toolName: 'task', input: JSON.stringify({ action: 'create', trigger_ids: ['e1'] }) }), 'turn1', null);
  add.run('agent.tool', 1, 26, JSON.stringify({ toolId: 'c1', toolName: 'task', output: 'Created t50: compact work' }), 'turn1', 'COMPLETED');
  add.run('agent.tool_called', 2, 35, JSON.stringify({ toolId: 'r1', toolName: 'task', input: JSON.stringify({ action: 'route', task_id: 't50', trigger_ids: ['e2'] }) }), 'turn2', null);
  add.run('agent.tool', 2, 36, JSON.stringify({ toolId: 'r1', toolName: 'task', output: 'Routed 1 input(s) to t50 as owner; status running.' }), 'turn2', 'COMPLETED');
  db.close();

  const created = readReviewCase({ id: 'primary', dataDir }, { seq: 1 });
  assert.equal(created.coverage.exactAction, true);
  assert.equal(created.decisionPoint.tool?.tool, 'task');
  assert.equal(created.decisionPoint.tool?.toolId, 'c1');
  assert.ok(created.router.observed.some((item) => item.tool === 'messages'));
  for (const name of ['chats','list_chats','list_chat_members']) {
    assert.ok(created.router.observed.some((item) => item.tool === name));
  }
  assert.ok(created.router.actionEvidence.some((item) => item.tool === 'task' && item.toolId === 'c1'));

  const routed = readReviewCase({ id: 'primary', dataDir }, { seq: 2 });
  assert.equal(routed.coverage.exactAction, true);
  assert.equal(routed.decisionPoint.tool?.tool, 'task');
  assert.equal(routed.decisionPoint.tool?.toolId, 'r1');
});
