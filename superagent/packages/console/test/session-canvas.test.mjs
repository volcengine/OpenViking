// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  buildActivityCanvasEntries,
  buildSessionCanvasModel,
  filterCanvasRowsByTask,
  formatCanvasDuration,
  layoutSessionCanvas,
} from '../console/session-canvas.js';
import { buildCausalCanvasModel, layoutCausalCanvas } from '../console/canvas-causal.js';
import { buildGanttModel } from '../console/canvas-gantt.js';
import { flowFingerprint } from '../console/session-feed.js';
import { readConversation } from '../src/console/conversation.mjs';
import { readReviewFlow } from '../src/console/review-cases.mjs';
import { readTask } from '../src/console/tasks.mjs';

const baseAt = Date.parse('2026-12-17T10:00:00Z');
const person = (item) => item.sender || item.senderId || 'unknown';
const isBot = (item) => item.source === 'outbox';
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

test('buildSessionCanvasModel folds consecutive silent messages and expands on demand', () => {
  const rows = [
    { source: 'connector_events', seq: 1, senderId: 'u1', sender: '林泽', at: baseAt, ledger: 'silent', workers: [], content: { text: '早' } },
    { source: 'connector_events', seq: 2, senderId: 'u2', sender: '亚农', at: baseAt + 30_000, ledger: 'silent', workers: [], content: { text: '今天排期看下' } },
    { source: 'connector_events', seq: 3, senderId: 'u3', sender: '罗瑜', at: baseAt + 90_000, ledger: 'delivered', workers: [], content: { text: '@Vika 帮我看下 PR' } },
    { source: 'outbox', id: 10, inboundSeq: 3, status: 'SENT', at: baseAt + 110_000, content: { text: '好的，这就看。' } },
  ];

  const folded = buildSessionCanvasModel(rows, {}, { person, isBot, dayOf, foldSilent: true });
  const silentNodes = folded.trunkNodes.filter((n) => n.kind === 'silent-fold');
  assert.equal(silentNodes.length, 1);
  assert.equal(silentNodes[0].count, 2);
  assert.deepEqual(silentNodes[0].senders, ['林泽', '亚农']);
  assert.equal(folded.stats.silentFoldedMessages, 2);

  const expanded = buildSessionCanvasModel(rows, {}, {
    person,
    isBot,
    dayOf,
    foldSilent: true,
    expandedSilentIds: new Set([silentNodes[0].id]),
  });
  assert.equal(expanded.trunkNodes.filter((n) => n.kind === 'silent-fold').length, 0);
  assert.equal(expanded.trunkNodes.filter((n) => n.kind === 'inbound').length, 3);
});

test('buildSessionCanvasModel connects dispatch, multi-round route/reopen, follows, and report returns', () => {
  const rows = [
    {
      source: 'connector_events', seq: 10, senderId: 'u1', sender: '吴律', at: baseAt,
      workers: ['t465'],
      workerLinks: [{ id: 't465', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '修一下顶栏重叠' },
    },
    {
      source: 'outbox', id: 101, inboundSeq: 10, status: 'SENT', at: baseAt + 120_000,
      reportTasks: [{ id: 't465', round: 1, state: 'done' }],
      content: { text: '已改完并推送。' },
    },
    {
      source: 'connector_events', seq: 11, senderId: 'u1', sender: '吴律', at: baseAt + 180_000,
      workers: ['t465'],
      workerLinks: [{ id: 't465', relation: 'reopen', round: 2, role: 'owner', handedBack: false }],
      content: { text: '画布和时间轴放上面吧' },
    },
    {
      source: 'outbox', id: 102, inboundSeq: 11, status: 'SENT', at: baseAt + 300_000,
      reportTasks: [{ id: 't465', round: 2, state: 'done' }],
      content: { text: '已移到顶栏中间列。' },
    },
    {
      source: 'connector_events', seq: 12, senderId: 'u1', sender: '吴律', at: baseAt + 360_000,
      workers: ['t466'],
      workerLinks: [{ id: 't466', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '管理台会话页也加画布模式' },
    },
  ];
  const tasks = {
    t465: { id: 't465', title: '收口顶栏重叠', status: 'done', parentId: null, originSeq: 10, rounds: 2, turns: 2, createdAt: baseAt, endedAt: baseAt + 295_000 },
    t466: { id: 't466', title: '会话页新增画布模式', status: 'running', parentId: 't465', originSeq: 12, rounds: 1, turns: 1, createdAt: baseAt + 360_000, endedAt: null },
  };

  const model = buildSessionCanvasModel(rows, tasks, { person, isBot, dayOf });
  assert.equal(model.workers.length, 2);
  assert.equal(model.stats.dispatchCount, 3);
  assert.equal(model.stats.returnCount, 2);
  assert.equal(model.stats.followsCount, 1);

  const dispatchEdges = model.edges.filter((e) => e.kind === 'dispatch');
  assert.deepEqual(dispatchEdges.map((e) => [e.taskId, e.relation, e.round]), [
    ['t465', 'create', 1],
    ['t465', 'reopen', 2],
    ['t466', 'create', 1],
  ]);
  const followsEdge = model.edges.find((e) => e.kind === 'follows');
  assert.equal(followsEdge.from, 'worker:t465');
  assert.equal(followsEdge.to, 'worker:t466');

  const layout = layoutSessionCanvas(model);
  const w1 = layout.boxes.get('worker:t465');
  const w2 = layout.boxes.get('worker:t466');
  assert.ok(w1 && w2);
  // Follows child aligns cleanly in the same lane below parent without overlap.
  assert.equal(w1.lane, w2.lane);
  assert.ok(w2.y >= w1.y + w1.h);
  assert.ok(layout.edgePaths.every((ep) => ep.d.startsWith('M ')));
  assert.ok(layout.edgePaths.filter((ep) => ep.edge.kind !== 'spine').every((ep) => ep.labelPos != null));
});

test('layoutSessionCanvas fans overlapping concurrent Workers into separate non-overlapping lanes', () => {
  const rows = [
    {
      source: 'connector_events', seq: 20, senderId: 'u1', sender: '吴律', at: baseAt,
      workers: ['t1', 't2'],
      workerLinks: [
        { id: 't1', relation: 'create', round: 1, role: 'owner', handedBack: false },
        { id: 't2', relation: 'create', round: 1, role: 'owner', handedBack: false },
      ],
      content: { text: '同时跑两个任务' },
    },
  ];
  const tasks = {
    t1: { id: 't1', title: '任务一', status: 'running', createdAt: baseAt },
    t2: { id: 't2', title: '任务二', status: 'running', createdAt: baseAt + 1000 },
  };
  const model = buildSessionCanvasModel(rows, tasks, { person, isBot, dayOf });
  const layout = layoutSessionCanvas(model);
  const b1 = layout.boxes.get('worker:t1');
  const b2 = layout.boxes.get('worker:t2');
  assert.equal(layout.laneCount, 2);
  assert.notEqual(b1.lane, b2.lane);
  assert.ok(b2.x >= b1.x + b1.w);
});

test('formatCanvasDuration and flowFingerprint handle task status updates cleanly', () => {
  assert.equal(formatCanvasDuration(45_000), '45s');
  assert.equal(formatCanvasDuration(125_000), '2m');
  assert.equal(formatCanvasDuration(3_900_000), '1h5m');
  assert.equal(formatCanvasDuration(-1), '');

  const entries = [{ source: 'connector_events', seq: 1, at: baseAt, sender: '吴律', workers: ['t1'], content: { text: 'go' } }];
  const fpRunning = flowFingerprint(entries, { t1: { status: 'running', rounds: 1, turns: 1 } });
  const fpDone = flowFingerprint(entries, { t1: { status: 'done', rounds: 1, turns: 2 } });
  assert.notEqual(fpRunning, fpDone);
});

test('readReviewFlow enriches tasks, workerLinks, and reportTasks, and readTask exposes origin', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ovsa-canvas-'));
  const dbPath = path.join(dir, 'superagent.sqlite3');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE connector_events (
        seq INTEGER PRIMARY KEY,
        event_id TEXT,
        source TEXT,
        connector_instance TEXT,
        kind TEXT,
        chat_id TEXT,
        chat_type TEXT,
        thread_id TEXT,
        thread_root_id TEXT,
        root_id TEXT,
        parent_id TEXT,
        message_id TEXT,
        sender_id TEXT,
        sender_type TEXT,
        message_type TEXT,
        content TEXT,
        mentions_json TEXT,
        event_json TEXT,
        status TEXT,
        filter_reason TEXT,
        listen TEXT,
        create_time_ms INTEGER,
        received_at_ms INTEGER
      );
      CREATE TABLE decisions (
        seq INTEGER,
        connector_instance TEXT,
        event_id TEXT,
        outcome TEXT,
        covered_by TEXT,
        decided_at_ms INTEGER
      );
      CREATE TABLE activities (
        id INTEGER PRIMARY KEY,
        kind TEXT,
        inbound_seq INTEGER,
        occurred_at_ms INTEGER,
        detail_json TEXT,
        summary TEXT,
        status TEXT,
        turn_id TEXT
      );
      CREATE TABLE outbox (
        id INTEGER PRIMARY KEY,
        connector TEXT,
        chat_id TEXT,
        conv_key TEXT,
        inbound_seq INTEGER,
        action TEXT,
        status TEXT,
        payload_json TEXT,
        remote_message_id TEXT,
        attempt_count INTEGER,
        last_error TEXT,
        created_at_ms INTEGER,
        sent_at_ms INTEGER,
        updated_at_ms INTEGER
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        title TEXT,
        status TEXT,
        origin_seq INTEGER,
        origin_instance TEXT,
        origin_chat TEXT,
        origin_thread TEXT,
        parent_id TEXT,
        runtime TEXT,
        model TEXT,
        effort TEXT,
        requester_name TEXT,
        note TEXT,
        summary TEXT,
        draft TEXT,
        question TEXT,
        artifacts_json TEXT,
        turns INTEGER,
        round INTEGER,
        native_session TEXT,
        last_session TEXT,
        session_id TEXT,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        ended_at_ms INTEGER
      );
      CREATE TABLE task_rounds (
        task_id TEXT,
        round INTEGER,
        origin_seq INTEGER,
        requester_name TEXT,
        opened_at_ms INTEGER,
        ended_at_ms INTEGER,
        outcome TEXT
      );
      CREATE TABLE task_inputs (
        id INTEGER PRIMARY KEY,
        task_id TEXT,
        seq INTEGER,
        round INTEGER,
        role TEXT,
        text TEXT,
        created_at_ms INTEGER,
        delivered_at_ms INTEGER,
        handed_back_at_ms INTEGER
      );
      CREATE TABLE task_reports (
        id INTEGER PRIMARY KEY,
        task_id TEXT,
        round INTEGER,
        state TEXT,
        summary TEXT,
        draft TEXT,
        question TEXT,
        created_at_ms INTEGER,
        relayed_at_ms INTEGER
      );
      CREATE TABLE task_report_deliveries (
        report_id INTEGER PRIMARY KEY,
        outbox_id INTEGER,
        settled_at_ms INTEGER,
        settled_by TEXT
      );
    `);

    db.prepare(`INSERT INTO connector_events (seq,event_id,source,connector_instance,kind,chat_id,chat_type,message_id,sender_id,sender_type,message_type,content,event_json,create_time_ms,received_at_ms)
      VALUES (1,'e1','lark','lark','message.created','oc_demo','p2p','m1','u1','user','text','做个画布','{"actor":{"name":"吴律"}}',?,?)`).run(baseAt, baseAt);
    db.prepare(`INSERT INTO connector_events (seq,event_id,source,connector_instance,kind,chat_id,chat_type,message_id,sender_id,sender_type,message_type,content,event_json,create_time_ms,received_at_ms)
      VALUES (2,'e2','lark','lark','message.created','oc_demo','p2p','m2','u1','user','text','再加个暗色图','{"actor":{"name":"吴律"}}',?,?)`).run(baseAt + 60_000, baseAt + 60_000);

    db.prepare(`INSERT INTO tasks (id,title,status,origin_seq,origin_instance,origin_chat,parent_id,runtime,model,requester_name,summary,artifacts_json,turns,round,created_at_ms,updated_at_ms,ended_at_ms)
      VALUES ('t10','实现画布','done',1,'lark','oc_demo','t9','agy','gemini-4','吴律','已完成画布与测试','[]',2,2,?,?,?)`).run(baseAt, baseAt + 120_000, baseAt + 120_000);
    db.prepare(`INSERT INTO task_rounds VALUES ('t10',1,1,'吴律',?,?,'done')`).run(baseAt, baseAt + 50_000);
    db.prepare(`INSERT INTO task_rounds VALUES ('t10',2,2,'吴律',?,?,'done')`).run(baseAt + 60_000, baseAt + 120_000);
    db.prepare(`INSERT INTO task_inputs VALUES (1,'t10',1,1,'owner','做个画布',?,?,NULL)`).run(baseAt, baseAt + 500);
    db.prepare(`INSERT INTO task_inputs VALUES (2,'t10',2,2,'owner','再加个暗色图',?,?,NULL)`).run(baseAt + 60_000, baseAt + 60_500);

    db.prepare(`INSERT INTO outbox (id,connector,chat_id,inbound_seq,action,status,payload_json,remote_message_id,attempt_count,created_at_ms,sent_at_ms,updated_at_ms)
      VALUES (50,'lark','oc_demo',2,'message.reply','SENT','{"text":"画布与深浅色截图已完成"}','rm1',1,?,?,?)`).run(baseAt + 120_000, baseAt + 120_000, baseAt + 120_000);
    db.prepare(`INSERT INTO task_reports VALUES (9,'t10',2,'done','done','画布已完成','',?,?)`).run(baseAt + 119_000, baseAt + 120_000);
    db.prepare(`INSERT INTO task_report_deliveries VALUES (9,50,?,'reply_message')`).run(baseAt + 120_000);
  } finally {
    db.close();
  }

  try {
    const agent = { id: 'primary', dataDir: dir };
    const flow = readReviewFlow(agent, { connector: 'lark', chat: 'oc_demo', thread: null, main: false, cursor: null });
    assert.equal(flow.entries.length, 3);
    assert.ok(flow.tasks.t10);
    assert.equal(flow.tasks.t10.parentId, 't9');
    assert.equal(flow.tasks.t10.rounds, 2);
    assert.deepEqual(flow.tasks.t10.roundSpans, [
      { round: 1, originSeq: 1, openedAt: baseAt, endedAt: baseAt + 50_000, outcome: 'done' },
      { round: 2, originSeq: 2, openedAt: baseAt + 60_000, endedAt: baseAt + 120_000, outcome: 'done' },
    ]);

    const m1 = flow.entries.find((e) => e.seq === 1);
    const m2 = flow.entries.find((e) => e.seq === 2);
    const reply = flow.entries.find((e) => e.source === 'outbox');
    assert.deepEqual(m1.workerLinks, [{ id: 't10', relation: 'create', round: 1, role: 'owner', handedBack: false }]);
    assert.deepEqual(m2.workerLinks, [{ id: 't10', relation: 'reopen', round: 2, role: 'owner', handedBack: false }]);
    assert.deepEqual(reply.reportTasks, [{ id: 't10', round: 2, state: 'done' }]);

    const taskDetail = readTask(agent, 't10');
    assert.deepEqual(taskDetail.origin, {
      connector: 'lark',
      chat: 'oc_demo',
      thread: null,
      seq: 1,
      at: baseAt,
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('console.css and router-review.js preserve canvas dual-theme tokens, hidden guards, and task drawer wiring', async () => {
  const [css, reviewJs, consoleJs] = await Promise.all([
    fs.readFile(new URL('../console/console.css', import.meta.url), 'utf8'),
    fs.readFile(new URL('../console/router-review.js', import.meta.url), 'utf8'),
    fs.readFile(new URL('../console/console.js', import.meta.url), 'utf8'),
  ]);
  assert.match(css, /--conv-canvas-dot:\s*light-dark\(/);
  assert.match(css, /--conv-canvas-stage-bg:\s*light-dark\(/);
  assert.match(css, /\.conv-canvas-stage\[hidden\]/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\.conv-canvas-worker\.is-running\s+\.conv-canvas-status-dot/);
  assert.match(reviewJs, /createSessionCanvas\(/);
  assert.match(reviewJs, /sessionCanvas\.destroy\(\)/);
  assert.match(consoleJs, /onOpenTask:\s*\(taskId,\s*triggerEl\)\s*=>\s*openTask\(taskId,\s*triggerEl\)/);
  assert.match(consoleJs, /task-canvas-link/);
  assert.match(consoleJs, /isActivityCanvasView\(/);
  assert.match(consoleJs, /renderActivityCanvas\(/);
  assert.match(css, /\.page-workspace\[data-view-page="activity"\]\[data-activity-mode="canvas"\]/);
  assert.match(css, /\.conv-canvas-source-row\s*\{/);
});

test('buildActivityCanvasEntries preserves source badges, cross-chat deliveries, and folds cross-chat silent runs', () => {
  const rounds = [
    {
      seq: 501, at: baseAt, sender: '林泽', source: 'lark', sourceType: 'group', sourceName: '研发群 A', chatId: 'oc_a',
      decision: 'silent', text: '收到', tasks: [], replies: [],
    },
    {
      seq: 502, at: baseAt + 20_000, sender: '亚农', source: 'lark', sourceType: 'group', sourceName: '前端群 B', chatId: 'oc_b',
      decision: 'covered', group: 'seq:503', text: '好的', tasks: [], replies: [],
    },
    {
      seq: 503, at: baseAt + 60_000, sender: '吴律', source: 'lark', sourceType: 'p2p', sourceName: null, chatId: 'oc_dm',
      decision: 'task', text: '帮我发群公告',
      tasks: [{ id: 't88', title: '发布群公告', status: 'done', runtime: 'agy' }],
      workerLinks: [{ id: 't88', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      replies: [
        { outboxId: 901, at: baseAt + 70_000, state: 'sent', action: 'message.reply', text: '这就处理' },
        {
          outboxId: 902, at: baseAt + 180_000, state: 'sent', action: 'message.send', text: '公告已发至研发群 A',
          crossChat: { chatId: 'oc_a', name: '研发群 A', notifyOwner: false },
          reportTasks: [{ id: 't88', round: 1, state: 'done' }],
        },
      ],
    },
  ];
  const tasks = {
    t88: { id: 't88', title: '发布群公告', status: 'done', rounds: 1, turns: 1, createdAt: baseAt + 60_000, endedAt: baseAt + 178_000 },
  };
  const entries = buildActivityCanvasEntries(rounds);
  assert.equal(entries.length, 5);
  const model = buildSessionCanvasModel(entries, tasks, { person, isBot, dayOf, foldSilent: true, globalMode: true });
  const silentFolds = model.trunkNodes.filter((n) => n.kind === 'silent-fold');
  assert.equal(silentFolds.length, 1);
  assert.equal(silentFolds[0].count, 2);
  assert.deepEqual(silentFolds[0].sources, ['研发群 A', '前端群 B']);
  assert.equal(model.workers.length, 1);
  assert.equal(model.stats.dispatchCount, 1);
  assert.equal(model.stats.returnCount, 1);
  assert.equal(model.stats.crossChatCount, 1);
  const crossOut = model.trunkNodes.find((n) => n.kind === 'outbound' && n.crossChat);
  assert.equal(crossOut.crossChat.name, '研发群 A');
});

test('readConversation enriches tasks, workerLinks, reportTasks, and crossChat metadata', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ovsa-act-canvas-'));
  const dbPath = path.join(dir, 'superagent.sqlite3');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE chat_sources (chat_id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE cognition_journal (id INTEGER PRIMARY KEY, kind TEXT, inbound_seq INTEGER, epoch INTEGER);
      CREATE TABLE connector_events (
        seq INTEGER PRIMARY KEY, event_id TEXT, source TEXT, connector_instance TEXT, kind TEXT,
        chat_id TEXT, chat_type TEXT, message_id TEXT, sender_id TEXT, sender_type TEXT,
        message_type TEXT, content TEXT, mentions_json TEXT, create_time_ms INTEGER, received_at_ms INTEGER
      );
      CREATE TABLE decisions (seq INTEGER, outcome TEXT, decided_at_ms INTEGER, covered_by TEXT);
      CREATE TABLE activities (
        id INTEGER PRIMARY KEY, kind TEXT, inbound_seq INTEGER, occurred_at_ms INTEGER,
        source_type TEXT, source_name TEXT, source_ref TEXT, title TEXT, summary TEXT, status TEXT,
        outbox_id INTEGER, detail_json TEXT
      );
      CREATE TABLE outbox (id INTEGER PRIMARY KEY, action TEXT, chat_id TEXT, payload_json TEXT);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, title TEXT, status TEXT, origin_seq INTEGER, parent_id TEXT,
        runtime TEXT, model TEXT, effort TEXT, requester_name TEXT, summary TEXT, draft TEXT,
        question TEXT, turns INTEGER, round INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER, ended_at_ms INTEGER
      );
      CREATE TABLE task_rounds (task_id TEXT, round INTEGER, origin_seq INTEGER, opened_at_ms INTEGER, ended_at_ms INTEGER, outcome TEXT);
      CREATE TABLE task_inputs (id INTEGER PRIMARY KEY, task_id TEXT, seq INTEGER, round INTEGER, role TEXT, text TEXT, created_at_ms INTEGER, handed_back_at_ms INTEGER);
      CREATE TABLE task_reports (id INTEGER PRIMARY KEY, task_id TEXT, round INTEGER, state TEXT, summary TEXT, created_at_ms INTEGER);
      CREATE TABLE task_report_deliveries (report_id INTEGER PRIMARY KEY, outbox_id INTEGER, settled_at_ms INTEGER, settled_by TEXT);
    `);

    db.prepare(`INSERT INTO chat_sources VALUES ('oc_grp', '前端群')`).run();
    db.prepare(`INSERT INTO connector_events VALUES (10,'e10','lark','lark','message.created','oc_dm','p2p','m10','u1','user','text','发群通知','[]',?,?)`).run(baseAt, baseAt);
    db.prepare(`INSERT INTO activities VALUES (1,'message.received',10,?,'p2p',NULL,'oc_dm','msg','发群通知','ok',NULL,'{}')`).run(baseAt);
    db.prepare(`INSERT INTO activities VALUES (2,'task.created',10,?,'p2p',NULL,'oc_dm','task','t20','ok',NULL,'{"task":"t20"}')`).run(baseAt + 500);
    db.prepare(`INSERT INTO activities VALUES (3,'delivery.sent',10,?,'p2p',NULL,'oc_dm','sent','已发群通知','ok',77,'{"action":"message.send"}')`).run(baseAt + 5000);
    db.prepare(`INSERT INTO outbox VALUES (77,'message.send','oc_grp','{"text":"跨群通知已发出"}')`).run();
    db.prepare(`INSERT INTO tasks VALUES ('t20','发送群通知','done',10,'t19','agy','gemini-4',NULL,'吴律','完成发送','','',1,1,?,?,?)`).run(baseAt, baseAt + 5000, baseAt + 5000);
    db.prepare(`INSERT INTO task_rounds VALUES ('t20',1,10,?,?,'done')`).run(baseAt, baseAt + 5000);
    db.prepare(`INSERT INTO task_inputs VALUES (1,'t20',10,1,'owner','发群通知',?,NULL)`).run(baseAt);
    db.prepare(`INSERT INTO task_reports VALUES (5,'t20',1,'done','ok',?)`).run(baseAt + 4800);
    db.prepare(`INSERT INTO task_report_deliveries VALUES (5,77,?,'send_message')`).run(baseAt + 5000);
  } finally {
    db.close();
  }

  try {
    const conv = readConversation({ id: 'primary', dataDir: dir });
    assert.equal(conv.rounds.length, 1);
    assert.ok(conv.tasks.t20);
    assert.equal(conv.tasks.t20.parentId, 't19');
    assert.deepEqual(conv.tasks.t20.roundSpans, [
      { round: 1, originSeq: 10, openedAt: baseAt, endedAt: baseAt + 5000, outcome: 'done' },
    ]);
    assert.deepEqual(conv.rounds[0].workerLinks, [{ id: 't20', relation: 'create', round: 1, role: 'owner', handedBack: false }]);
    assert.deepEqual(conv.rounds[0].replies[0].reportTasks, [{ id: 't20', round: 1, state: 'done' }]);
    assert.deepEqual(conv.rounds[0].replies[0].crossChat, { chatId: 'oc_grp', name: '前端群', notifyOwner: false });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildGanttModel computes per-round spans, wait gaps, derivation/return links, follows, and range filtering', () => {
  const t0 = baseAt;
  const rows = [
    {
      source: 'connector_events', seq: 1, senderId: 'u1', sender: '吴律', at: t0,
      workers: ['t1'], workerLinks: [{ id: 't1', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '启动 t1' },
    },
    {
      source: 'connector_events', seq: 2, senderId: 'u1', sender: '吴律', at: t0 + 10 * 60_000,
      workers: ['t2'], workerLinks: [{ id: 't2', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '并行启动 t2' },
    },
    {
      source: 'connector_events', seq: 3, senderId: 'u1', sender: '吴律', at: t0 + 40 * 60_000,
      workers: ['t1'], workerLinks: [{ id: 't1', relation: 'reopen', round: 2, role: 'owner', handedBack: false }],
      content: { text: '重开 t1 第二轮' },
    },
    {
      source: 'outbox', id: 101, inboundSeq: 3, status: 'SENT', at: t0 + 50 * 60_000,
      reportTasks: [{ id: 't1', round: 2, state: 'done' }],
      content: { text: 't1 二轮完成' },
    },
    {
      source: 'connector_events', seq: 4, senderId: 'u1', sender: '吴律', at: t0 + 180 * 60_000,
      workers: ['t3'], workerLinks: [{ id: 't3', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '三小时后启动 t3' },
    },
  ];
  const tasks = {
    t1: {
      id: 't1', title: '多轮任务', status: 'done', rounds: 2, createdAt: t0, endedAt: t0 + 50 * 60_000,
      roundSpans: [
        { round: 1, originSeq: 1, openedAt: t0, endedAt: t0 + 20 * 60_000, outcome: 'done' },
        { round: 2, originSeq: 3, openedAt: t0 + 40 * 60_000, endedAt: t0 + 50 * 60_000, outcome: 'done' },
      ],
    },
    t2: {
      id: 't2', title: '并发任务', status: 'done', rounds: 1, createdAt: t0 + 10 * 60_000, endedAt: t0 + 25 * 60_000,
      roundSpans: [
        { round: 1, originSeq: 2, openedAt: t0 + 10 * 60_000, endedAt: t0 + 25 * 60_000, outcome: 'done' },
      ],
    },
    t3: {
      id: 't3', title: '承接任务', status: 'running', parentId: 't1', rounds: 1, createdAt: t0 + 180 * 60_000, endedAt: null,
      roundSpans: [
        { round: 1, originSeq: 4, openedAt: t0 + 180 * 60_000, endedAt: null, outcome: null },
      ],
    },
  };
  const nowMs = t0 + 195 * 60_000;
  const model = buildSessionCanvasModel(rows, tasks, { person, isBot, dayOf });
  const all = buildGanttModel(model, { nowMs, rangeMode: 'all' });

  assert.equal(all.lanes.length, 3);
  assert.equal(all.stats.roundCount, 4);
  assert.equal(all.stats.peakConcurrency, 2); // t1 R1 [0,20m] overlaps t2 R1 [10m,25m]
  assert.equal(all.stats.liveCount, 1);
  assert.equal(all.followsEdges.length, 1);
  assert.equal(all.followsEdges[0].parentTaskId, 't1');
  assert.equal(all.followsEdges[0].taskId, 't3');
  // Vertical derivation links from Router trigger messages -> Worker round starts + return links back up
  assert.equal(all.derivationLinks.length, 4);
  assert.equal(all.returnLinks.length, 1);
  assert.equal(all.returnLinks[0].taskId, 't1');
  assert.equal(all.returnLinks[0].round, 2);
  // Both upper user trigger bubbles (`side='in'`) and lower AI reply bubbles (`side='out'`) are placed
  assert.ok(all.routerMarkers.some((m) => m.bubbleSide === 'in' && m.bubbleSlot >= 0));
  assert.ok(all.routerMarkers.some((m) => m.bubbleSide === 'out' && m.bubbleSlot >= 0 && m.kind === 'return'));
  // t1 active time = 20m + 10m = 30m (excludes the 20m wait gap!)
  const l1 = all.lanes.find((l) => l.taskId === 't1');
  assert.equal(l1.activeMs, 30 * 60_000);
  assert.equal(l1.waitSegments.length, 1);
  assert.equal(l1.waitSegments[0].durationMs, 20 * 60_000);
  assert.ok(all.ticks.length >= 3);
  assert.ok(all.nowPct != null);

  // Last 1h window keeps only t3 (t1 and t2 ended > 2h earlier)
  const last1h = buildGanttModel(model, { nowMs, rangeMode: '1h' });
  assert.deepEqual(last1h.lanes.map((l) => l.taskId), ['t3']);
});

test('buildGanttModel does not attach delayed returns to a different visible round', () => {
  const at = (minutes) => baseAt + minutes * 60_000;
  const taskId = 't1';
  const roundSpans = [1, 2].map((round) => ({
    round, originSeq: round, openedAt: at(round === 1 ? 0 : 140),
    endedAt: at(round === 1 ? 5 : 145), outcome: 'done',
  }));
  const rows = roundSpans.flatMap(({ round, openedAt }) => [
    {
      source: 'connector_events', seq: round, senderId: 'u1', sender: 'User', at: openedAt,
      workers: [taskId],
      workerLinks: [{ id: taskId, relation: round === 1 ? 'create' : 'reopen', round, role: 'owner', handedBack: false }],
      content: { text: `Start round ${round}` },
    },
    {
      source: 'outbox', id: 100 + round, inboundSeq: round, status: 'SENT', at: at(round === 1 ? 130 : 145),
      reportTasks: [{ id: taskId, round, state: 'done' }],
      content: { text: `Return from round ${round}` },
    },
  ]).sort((a, b) => a.at - b.at);
  const tasks = {
    [taskId]: { id: taskId, title: 'Two rounds', status: 'done', rounds: 2, createdAt: at(0), endedAt: at(145), roundSpans },
  };
  const model = buildSessionCanvasModel(rows, tasks, { person, isBot, dayOf });
  const nowMs = at(146);
  const all = buildGanttModel(model, { nowMs, rangeMode: 'all' });
  const links = (gantt) => gantt.returnLinks.map(({ markerId, round }) => [
    gantt.routerMarkers.find((marker) => marker.id === markerId)?.preview,
    round,
  ]);
  assert.deepEqual(links(all), [['Return from round 1', 1], ['Return from round 2', 2]]);

  const recent = buildGanttModel(model, { nowMs, rangeMode: '1h' });
  assert.deepEqual(recent.lanes[0].rounds.map(({ round }) => round), [2]);
  assert.ok(recent.routerMarkers.some(({ preview }) => preview === 'Return from round 1'));
  assert.deepEqual(links(recent), [['Return from round 2', 2]]);
});

test('buildCausalCanvasModel separates user spine (Col 0), AI decisions/Workers (Col 1), and Worker returns (Col 2)', () => {
  const rows = [
    // 1. Direct reply row
    { source: 'connector_events', seq: 1, senderId: 'u1', sender: '吴律', at: baseAt, ledger: 'delivered', workers: [], content: { text: '这个能改吗' } },
    { source: 'outbox', id: 10, inboundSeq: 1, status: 'SENT', at: baseAt + 10_000, content: { text: '可以改。' } },
    // 2. Single silent message -> visible right-hand "不回复" capsule
    { source: 'connector_events', seq: 2, senderId: 'u2', sender: '罗瑜', at: baseAt + 30_000, ledger: 'silent', silentReason: '群内同事讨论，未点名 Vika', workers: [], content: { text: '大家看下这个图' } },
    // 3. Covered batch (seq 3 covered by seq 4) -> many-to-one into direct reply
    { source: 'connector_events', seq: 3, senderId: 'u1', sender: '吴律', at: baseAt + 60_000, ledger: 'delivered', coveredBySeq: 4, workers: [], content: { text: '第一句背景' } },
    { source: 'connector_events', seq: 4, senderId: 'u1', sender: '吴律', at: baseAt + 65_000, ledger: 'delivered', workers: [], content: { text: '第二句一起回' } },
    { source: 'outbox', id: 11, inboundSeq: 4, status: 'SENT', at: baseAt + 75_000, content: { text: '收到两条，一起回复。' } },
    // 4. Worker R1 with immediate ack (Col 1) + Worker card (Col 1) + final return reply (Col 2)
    {
      source: 'connector_events', seq: 5, senderId: 'u1', sender: '吴律', at: baseAt + 120_000,
      workers: ['t466'], workerLinks: [{ id: 't466', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '加上画布模式' },
    },
    { source: 'outbox', id: 12, inboundSeq: 5, status: 'SENT', at: baseAt + 125_000, content: { text: '好嘞，这就改。' } },
    { source: 'outbox', id: 13, inboundSeq: 5, status: 'SENT', at: baseAt + 300_000, reportTasks: [{ id: 't466', round: 1, state: 'done' }], content: { text: 'R1 已完成并截图。' } },
    // 5. Worker R2 reopen + follow-up routed to SAME R2 -> single R2 Worker card (no duplicate card!)
    {
      source: 'connector_events', seq: 6, senderId: 'u1', sender: '吴律', at: baseAt + 360_000,
      workers: ['t466'], workerLinks: [{ id: 't466', relation: 'reopen', round: 2, role: 'owner', handedBack: false }],
      content: { text: '再改一下布局' },
    },
    {
      source: 'connector_events', seq: 7, senderId: 'u1', sender: '吴律', at: baseAt + 390_000,
      workers: ['t466'], workerLinks: [{ id: 't466', relation: 'route', round: 2, role: 'owner', handedBack: false }],
      content: { text: '顺手把高度调大一点' },
    },
    { source: 'outbox', id: 14, inboundSeq: 6, status: 'SENT', at: baseAt + 480_000, reportTasks: [{ id: 't466', round: 2, state: 'done' }], content: { text: 'R2 已完成。' } },
  ];
  const tasks = {
    t466: {
      id: 't466', title: '管理台画布优化', status: 'done', rounds: 2, turns: 2, createdAt: baseAt + 120_000, endedAt: baseAt + 480_000,
      roundSpans: [
        { round: 1, originSeq: 5, openedAt: baseAt + 120_000, endedAt: baseAt + 300_000, outcome: 'done' },
        { round: 2, originSeq: 6, openedAt: baseAt + 360_000, endedAt: baseAt + 480_000, outcome: 'done' },
      ],
    },
  };

  const model = buildCausalCanvasModel(rows, tasks, { person, isBot, dayOf, foldSilent: true });
  const contentRows = model.rows.filter((r) => r.kind !== 'day');
  assert.equal(contentRows.length, 6);
  assert.equal(model.hasCol2, true);
  // Row 0: Direct reply in Col 1
  assert.equal(contentRows[0].col1[0].kind, 'direct-reply');
  // Row 1: Single silent has right-hand silent-decision capsule with reason
  assert.equal(contentRows[1].col1[0].kind, 'silent-decision');
  assert.match(contentRows[1].col1[0].reason, /未点名/);
  // Row 2: Covered batch has 2 inputs in Col 0 converging onto 1 Col 1 direct reply
  assert.equal(contentRows[2].col0.length, 2);
  assert.equal(contentRows[2].col1.length, 1);
  // Row 3: Ack + Worker R1 in Col 1, R1 report return in Col 2
  assert.deepEqual(contentRows[3].col1.map((n) => n.kind), ['ack', 'worker-round']);
  assert.equal(contentRows[3].col2.length, 1);
  assert.equal(contentRows[3].col2[0].kind, 'return-reply');
  // Row 4: Worker R2 in Col 1 (with followUpCount=1), R2 report return in Col 2; Row 5 reuses R2 instead of duplicating card
  assert.equal(contentRows[4].col1[0].kind, 'worker-round');
  assert.equal(contentRows[4].col1[0].round, 2);
  assert.equal(contentRows[4].col1[0].followUpCount, 1);
  assert.equal(contentRows[4].col2.length, 1);
  assert.equal(contentRows[5].col1[0].kind, 'worker-followup-ref');
  assert.equal(model.stats.workerRoundCount, 2);
  const chains = model.edges.filter((e) => e.kind === 'round-chain');
  assert.equal(chains.length, 1);
  assert.equal(chains[0].fromRound, 1);
  assert.equal(chains[0].toRound, 2);

  const layout = layoutCausalCanvas(model);
  assert.equal(layout.columns.hasCol2, true);
  assert.ok(layout.columns.col2X > layout.columns.col1X);
  assert.ok(layout.columns.col1X > layout.columns.col0X);
  assert.ok(layout.edgePaths.every((ep) => ep.d.startsWith('M ')));
});

test('filterCanvasRowsByTask isolates a single task across both Causal Canvas and Swimlane Gantt', () => {
  const rows = [
    // Unrelated chatter
    { source: 'connector_events', seq: 1, senderId: 'u1', sender: '吴律', at: baseAt, ledger: 'delivered', workers: [], content: { text: '早安' } },
    { source: 'outbox', id: 10, inboundSeq: 1, status: 'SENT', at: baseAt + 5_000, content: { text: '早！' } },
    // Task t1 (older, 3 hours before t2)
    {
      source: 'connector_events', seq: 2, senderId: 'u1', sender: '吴律', at: baseAt + 10_000,
      workers: ['t1'], workerLinks: [{ id: 't1', relation: 'create', round: 1, role: 'owner', handedBack: false }],
      content: { text: '修一下顶栏' },
    },
    { source: 'outbox', id: 11, inboundSeq: 2, status: 'SENT', at: baseAt + 120_000, reportTasks: [{ id: 't1', round: 1, state: 'done' }], content: { text: 't1 已修完。' } },
    // Task t2 (much later) with covered context + transitional ack + report return + multi-task link stripping
    { source: 'connector_events', seq: 3, senderId: 'u1', sender: '吴律', at: baseAt + 10_800_000, ledger: 'delivered', coveredBySeq: 4, workers: [], content: { text: '附一张图' } },
    {
      source: 'connector_events', seq: 4, senderId: 'u1', sender: '吴律', at: baseAt + 10_805_000,
      workers: ['t1', 't2'],
      workerLinks: [
        { id: 't1', relation: 'route', round: 1, role: 'context', handedBack: false },
        { id: 't2', relation: 'create', round: 1, role: 'owner', handedBack: false },
      ],
      content: { text: '加个任务筛选' },
    },
    { source: 'outbox', id: 12, inboundSeq: 4, status: 'SENT', at: baseAt + 10_810_000, content: { text: '好的，马上加。' } },
    { source: 'outbox', id: 13, inboundSeq: 4, status: 'SENT', at: baseAt + 11_100_000, reportTasks: [{ id: 't2', round: 1, state: 'done' }], content: { text: 't2 已上线。' } },
  ];
  const tasks = {
    t1: {
      id: 't1', title: '修顶栏', status: 'done', rounds: 1, createdAt: baseAt + 10_000, endedAt: baseAt + 120_000,
      roundSpans: [{ round: 1, originSeq: 2, openedAt: baseAt + 10_000, endedAt: baseAt + 120_000, outcome: 'done' }],
    },
    t2: {
      id: 't2', title: '任务筛选', status: 'done', rounds: 1, createdAt: baseAt + 10_805_000, endedAt: baseAt + 11_100_000,
      roundSpans: [{ round: 1, originSeq: 4, openedAt: baseAt + 10_805_000, endedAt: baseAt + 11_100_000, outcome: 'done' }],
    },
  };

  const filtered = filterCanvasRowsByTask(rows, 't2', isBot);
  assert.deepEqual(filtered.filter((r) => !isBot(r)).map((r) => r.seq), [3, 4]);
  assert.deepEqual(filtered.filter((r) => isBot(r)).map((r) => r.id), [12, 13]);
  // Unrelated t1 link on seq 4 must be stripped
  assert.deepEqual(filtered.find((r) => r.seq === 4).workers, ['t2']);

  // Causal Canvas fed with filtered rows shows ONLY t2
  const causal = buildCausalCanvasModel(filtered, tasks, { person, isBot, dayOf, foldSilent: false });
  assert.equal(causal.stats.workerCount, 1);
  assert.equal(causal.stats.workerRoundCount, 1);
  assert.equal(causal.rows.filter((r) => r.kind !== 'day').length, 1);
  assert.equal(causal.rows.find((r) => r.kind !== 'day').col0.length, 2);

  // Swimlane Gantt fed with filtered rows shows ONLY t2 and tightly fits t2's lifespan (~5m, not 3h+)
  const sessionModel = buildSessionCanvasModel(filtered, tasks, { person, isBot, dayOf, foldSilent: false });
  const gantt = buildGanttModel(sessionModel, { nowMs: baseAt + 11_200_000, rangeMode: 'all' });
  assert.deepEqual(gantt.lanes.map((l) => l.taskId), ['t2']);
  assert.ok(gantt.spanMs < 15 * 60_000, `expected tight time span for t2, got ${gantt.spanMs}ms`);
  assert.ok(gantt.routerMarkers.some((m) => m.bubbleSide === 'in' && m.taskIds.includes('t2')));
  assert.ok(gantt.routerMarkers.some((m) => m.bubbleSide === 'out' && m.kind === 'return' && m.taskIds.includes('t2')));
});
