// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createConsoleServer } from '../src/console/server.mjs';

const NOW = Date.now();

function seedDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, content TEXT NOT NULL, source TEXT NOT NULL,
      message_type TEXT, sender_type TEXT, sender_id TEXT, message_id TEXT, mentions_json TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, action TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', source_ref TEXT, source_type TEXT, source_name TEXT, inbound_seq INTEGER, outbox_id INTEGER,
      status TEXT, detail_json TEXT NOT NULL DEFAULT '{}', occurred_at_ms INTEGER NOT NULL);
    CREATE TABLE inbox_pending (id INTEGER PRIMARY KEY, scope_key TEXT NOT NULL);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, requester_name TEXT,
      note TEXT NOT NULL DEFAULT '', runtime TEXT, session_id TEXT NOT NULL, native_session TEXT, workdir TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '',
      artifacts_json TEXT NOT NULL DEFAULT '[]', turns INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, ended_at_ms INTEGER);
    CREATE TABLE task_inputs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, role TEXT NOT NULL,
      text TEXT NOT NULL, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER);
    CREATE TABLE task_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, state TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL, relayed_at_ms INTEGER);
    CREATE TABLE task_report_deliveries (report_id INTEGER PRIMARY KEY, settled_at_ms INTEGER, settled_by TEXT);
    CREATE TABLE chat_sources (chat_id TEXT PRIMARY KEY, chat_type TEXT NOT NULL, name TEXT, source_ref TEXT,
      updated_at_ms INTEGER NOT NULL);
    CREATE TABLE timers (timer_id TEXT PRIMARY KEY, title TEXT NOT NULL, text TEXT NOT NULL, timezone TEXT NOT NULL,
      next_run_at_ms INTEGER NOT NULL, schedule_json TEXT NOT NULL, max_runs INTEGER, delivery_json TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL, last_run_at_ms INTEGER, run_count INTEGER NOT NULL DEFAULT 0);
  `);
  const meta = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
  meta.run('active_runtime', 'codex');
  meta.run('setting:codex_model', 'gpt-5.6-sol');
  meta.run('setting:codex_effort', 'medium');
  meta.run('global_cognition_epoch', '3');
  db.prepare('INSERT INTO inbox_pending(scope_key) VALUES (?)').run('x');
  db.prepare('INSERT INTO connector_events(seq, content, source, message_type, message_id, mentions_json) VALUES (?, ?, ?, ?, ?, ?)')
    .run(7, '@_user_1 帮我看下接入指南', 'lark', 'text', 'om_7', JSON.stringify([{ key: '@_user_1', name: 'Zayn' }]));
  db.prepare('INSERT INTO outbox(id, action, payload_json, status) VALUES (?, ?, ?, ?)')
    .run(1, 'message.reply', JSON.stringify({ content: { type: 'markdown', text: '已整理好' } }), 'SENT');
  const activity = db.prepare(`INSERT INTO activities(kind, title, summary, source_type, inbound_seq, outbox_id, status, detail_json, occurred_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  activity.run('message.received', '收到消息', '帮我看下接入指南', 'p2p', 7, null, 'DONE', '{}', NOW - 5000);
  activity.run('agent.turn_started', '开始一轮', '', 'p2p', 7, null, null,
    JSON.stringify({ runtime: 'codex', input: '[chat=oc_1 source=lark msg=om_7 event=e7 from=Ada owner=1] @Zayn 帮我看下接入指南' }), NOW - 4900);
  activity.run('agent.tool_called', '调用工具', 'mcp__personal_agent__openviking_find', 'p2p', 7, null, 'RUNNING', '{"toolName":"mcp__personal_agent__openviking_find"}', NOW - 4800);
  activity.run('delivery.sent', '已回复', '已整理好', 'p2p', 7, 1, 'SENT', '{"action":"message.reply"}', NOW - 4000);
  activity.run('agent.turn_completed', '完成一轮', '', 'p2p', 7, null, 'completed',
    '{"runtime":"codex","durationMs":6200,"inputTokens":128000,"contextWindow":256000}', NOW - 3900);
  activity.run('task.created', '交给 worker 的任务', 't1 整理接入说明', 'p2p', 7, null, null, '{"task":"t1"}', NOW - 3800);
  activity.run('task.reported', 'worker 汇报结果', 't1 done', 'p2p', 7, null, null, '{"task":"t1","state":"done"}', NOW - 3000);
  const task = db.prepare(`INSERT INTO tasks(id, title, status, requester_name, runtime, session_id, workdir, draft, artifacts_json,
    turns, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  task.run('t1', '整理接入说明', 'done', 'Ada', 'codex', 's1', '/tmp/t1', '已整理三项配置', '["接入说明.md"]', 1, NOW - 3800, NOW - 3000);
  task.run('t2', '检查测试结果', 'running', 'Ada', 'claude', 's2', '/tmp/t2', '', '[]', 1, NOW - 2000, NOW - 1000);
  db.prepare('INSERT INTO task_inputs(task_id, role, text, created_at_ms) VALUES (?, ?, ?, ?)')
    .run('t1', 'owner', '[chat=oc_1 source=lark from=Ada] 整理首次接入步骤', NOW - 3800);
  db.prepare('INSERT INTO task_reports(task_id, state, draft, created_at_ms) VALUES (?, ?, ?, ?)').run('t1', 'done', '已整理三项配置', NOW - 3000);
  db.prepare('INSERT INTO task_report_deliveries(report_id, settled_at_ms, settled_by) VALUES (?, ?, ?)').run(1, NOW - 2900, 'reply_message');
  db.prepare('INSERT INTO chat_sources(chat_id, chat_type, name, source_ref, updated_at_ms) VALUES (?, ?, ?, ?, ?)')
    .run('oc_1', 'group', '产品讨论', 'r', NOW);
  db.prepare(`INSERT INTO timers(timer_id, title, text, timezone, next_run_at_ms, schedule_json, delivery_json, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('tm_1', '汇总当天进展', '汇总', 'Asia/Shanghai', NOW + 3_600_000,
    '{"type":"daily","time":"18:00"}', '{"mode":"owner"}', NOW);
  db.close();
}

async function withConsole(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  seedDatabase(path.join(dataDir, 'superagent.sqlite3'));
  const health = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'degraded', activeTurns: 1, uptimeSeconds: 90,
      connectors: { lark: { state: 'running', running: true }, weixin: { state: 'reconnecting', running: false, retryAt: NOW + 5000 } } }));
  });
  await new Promise((resolve) => health.listen(0, '127.0.0.1', resolve));
  const manifest = path.join(root, 'config.json');
  fs.writeFileSync(manifest, JSON.stringify({
    version: 1,
    defaultInstance: 'alpha',
    env: { OV_SUPERAGENT_TIMER_STORAGE: 'sqlite' },
    agents: [{
      id: 'alpha', displayName: 'Alpha', profile: 'cli_alpha', port: health.address().port,
      connectors: ['lark', 'weixin'], channel: 'lark',
      dataDir, workspace: path.join(root, 'ws'), ovConfig: path.join(root, 'ov.json'), model: 'gpt-5.6-sol',
    }],
  }));
  const before = fs.statSync(path.join(dataDir, 'superagent.sqlite3')).mtimeMs;
  const server = await createConsoleServer({ port: 0, env: { OV_SUPERAGENT_CONFIG: manifest, HOME: root } });
  const get = async (route, headers = {}) => {
    const response = await fetch(`${server.url.replace(/\/$/, '')}${route}`, { headers });
    return { status: response.status, body: await response.json().catch(() => null), headers: response.headers };
  };
  try {
    await callback({ get, server, dataDir, before });
  } finally {
    await server.close();
    await new Promise((resolve) => health.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('console reads an instance\'s status, conversation, tasks, settings, channels and timers from its database', async () => {
  await withConsole(async ({ get, dataDir, before }) => {
    const { body: list } = await get('/api/instances');
    assert.deepEqual(list.instances.map((item) => item.id), ['alpha']);
    assert.equal(list.instances[0].dataDir, undefined, 'paths stay on the server');

    const { body: status } = await get('/api/instances/alpha/status');
    assert.equal(status.routerState, 'working');
    assert.equal(status.queued, 1);
    assert.equal(status.router.runtime, 'codex');
    assert.equal(status.router.model, 'gpt-5.6-sol');
    assert.deepEqual(status.tasks.slots, { used: 1, of: 3, reserved: 0, reservedOf: 1 });
    assert.deepEqual(status.connectors.map((item) => [item.id, item.state, item.primary]),
      [['lark', 'connected', true], ['weixin', 'reconnecting', false]]);

    const { body: conversation } = await get('/api/instances/alpha/conversation');
    assert.equal(conversation.rounds.length, 1);
    const [round] = conversation.rounds;
    assert.equal(round.text, '@Zayn 帮我看下接入指南');
    assert.equal(round.from, '飞书私聊');
    assert.equal(round.sender, 'Ada');
    assert.equal(round.decision, 'task', 'a round that handed work to a worker shows the task');
    assert.deepEqual(round.tasks.map((task) => [task.id, task.status]), [['t1', 'done']]);
    assert.deepEqual(round.replies.map((reply) => [reply.state, reply.text]), [['sent', '已整理好']]);
    assert.equal(round.tools, 1);
    assert.equal(round.durationMs, 6200);
    assert.equal(conversation.context.remaining, 128000);

    const { body: tasks } = await get('/api/instances/alpha/tasks');
    assert.deepEqual(tasks.tasks.map((task) => [task.id, task.status]), [['t2', 'running'], ['t1', 'done']]);
    const { body: task } = await get('/api/instances/alpha/tasks/t1');
    assert.equal(task.finalReport.draft, '已整理三项配置');
    assert.deepEqual(task.artifacts, ['接入说明.md']);
    assert.deepEqual(task.timeline.map((step) => step.label), ['创建任务', 'Worker 提交结果', '结果已送达']);
    assert.equal((await get('/api/instances/alpha/tasks/t9')).status, 404);
    const { body: session } = await get('/api/instances/alpha/tasks/t1/session');
    assert.equal(session.state, 'none');

    const { body: runtime } = await get('/api/instances/alpha/runtime');
    assert.equal(runtime.router.label, 'Codex');
    assert.equal(runtime.scheduler, 'workers');
    assert.ok(runtime.runtimes.some((item) => item.id === 'claude' && !item.current));

    const { body: channels } = await get('/api/instances/alpha/channels');
    assert.deepEqual(channels.chats.map((chat) => chat.name), ['产品讨论']);

    const { body: timers } = await get('/api/instances/alpha/timers');
    assert.equal(timers.storage, 'sqlite');
    assert.deepEqual(timers.timers.map((timer) => [timer.title, timer.schedule.type, timer.delivery.mode]), [['汇总当天进展', 'daily', 'owner']]);

    const { body: ov } = await get('/api/instances/alpha/openviking');
    assert.equal(ov.state, 'not_configured');

    assert.equal(fs.statSync(path.join(dataDir, 'superagent.sqlite3')).mtimeMs, before, 'the console never writes');
  });
});

test('console refuses other hosts, other origins, writes and unknown instances', async () => {
  await withConsole(async ({ get, server }) => {
    // fetch cannot set Host: a DNS-rebinding page would carry its own name.
    const rebound = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.port, path: '/api/instances', headers: { host: `evil.example:${server.port}` } },
        (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    assert.equal(rebound, 403);
    assert.equal((await get('/api/instances', { origin: 'http://evil.example' })).status, 403);
    assert.equal((await get('/api/instances/beta/status')).status, 404);
    assert.equal((await get('/api/instances/alpha/conversation?before=abc')).status, 400);
    const response = await fetch(`${server.url}api/instances`, { method: 'POST' });
    assert.equal(response.status, 405);
    const page = await fetch(server.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
  });
});
