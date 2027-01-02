// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { WorkerSettings } from '../../daemon/src/worker-settings.mjs';
import { saveWorkerProfiles } from '../../daemon/src/console-workers.mjs';
import { supportsFileReplaceRetry } from '../../daemon/src/platform/index.mjs';
import { InstanceLock } from '../../daemon/src/lock.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { settingsChannels } from '../console/settings-channels.js';
import { DEFAULT_CONSOLE_PORT, consoleAccess, createConsoleServer } from '../src/console/server.mjs';
import { createLarkReader } from '../src/console/lark.mjs';
import { createService } from '../src/console/service.mjs';
import { createSetupSessions } from '../src/console/setup.mjs';
import { WebPrompter } from '../../cli/src/web-prompter.mjs';
import { DEFAULT_PROMPT_DIR, LEGACY_OV_SOUL_URI, OV_SOUL_URI } from '../../daemon/src/conversation-policy.mjs';
import { Governance } from '../../daemon/src/governance.mjs';
import { ListenFile } from '../../daemon/src/listen-config.mjs';
import { createConsoleRouter, CONSOLE_GOVERNANCE_PATH, CONSOLE_ROUTER_PATH } from '../../daemon/src/console-router.mjs';
import { startHttpApi } from '../../daemon/src/http-api.mjs';

const NOW = Date.now();

function seedDatabase(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, event_id TEXT, content TEXT NOT NULL, source TEXT NOT NULL,
      message_type TEXT, sender_type TEXT, sender_id TEXT, message_id TEXT, mentions_json TEXT NOT NULL DEFAULT '[]',
      kind TEXT, chat_id TEXT, chat_type TEXT, thread_id TEXT, create_time_ms INTEGER, received_at_ms INTEGER);
    CREATE TABLE decisions (connector_instance TEXT NOT NULL, event_id TEXT NOT NULL, seq INTEGER NOT NULL, scope_key TEXT NOT NULL,
      outcome TEXT NOT NULL, decided_at_ms INTEGER NOT NULL, covered_by TEXT, PRIMARY KEY (connector_instance, event_id));
    CREATE TABLE cognition_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, epoch INTEGER NOT NULL, kind TEXT NOT NULL,
      at_ms INTEGER NOT NULL, inbound_seq INTEGER, text TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'COMMITTED');
    CREATE TABLE outbox (id INTEGER PRIMARY KEY, action TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL,
      connector TEXT, chat_id TEXT, remote_message_id TEXT, created_at_ms INTEGER, sent_at_ms INTEGER);
    CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', source_ref TEXT, source_type TEXT, source_name TEXT, inbound_seq INTEGER, outbox_id INTEGER,
      status TEXT, detail_json TEXT NOT NULL DEFAULT '{}', occurred_at_ms INTEGER NOT NULL);
    CREATE TABLE inbox_pending (id INTEGER PRIMARY KEY, scope_key TEXT NOT NULL, seq INTEGER);
    CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, requester_name TEXT,
      note TEXT NOT NULL DEFAULT '', runtime TEXT, model TEXT, effort TEXT, session_id TEXT NOT NULL, native_session TEXT, workdir TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '',
      artifacts_json TEXT NOT NULL DEFAULT '[]', turns INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, ended_at_ms INTEGER);
    CREATE TABLE task_inputs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, role TEXT NOT NULL,
      text TEXT NOT NULL, created_at_ms INTEGER NOT NULL, delivered_at_ms INTEGER);
    CREATE TABLE task_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, state TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', draft TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL, relayed_at_ms INTEGER);
    CREATE TABLE task_rounds (task_id TEXT NOT NULL, round INTEGER NOT NULL, requester_name TEXT, opened_at_ms INTEGER NOT NULL,
      ended_at_ms INTEGER, outcome TEXT, PRIMARY KEY (task_id, round));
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
  db.prepare('INSERT INTO inbox_pending(scope_key, seq) VALUES (?, ?)').run('x', 10);
  const event = db.prepare('INSERT INTO connector_events(seq, event_id, content, source, message_type, message_id, mentions_json) VALUES (?, ?, ?, ?, ?, ?, ?)');
  event.run(5, 'e5', '上个会话的消息', 'lark', 'text', 'om_5', '[]');
  event.run(7, 'e7', '@_user_1 帮我看下接入指南', 'lark', 'text', 'om_7', JSON.stringify([{ key: '@_user_1', name: 'Zayn' }]));
  event.run(8, 'e8', '第一句', 'lark', 'text', 'om_8', '[]');
  event.run(9, 'e9', '第二句，一起回', 'lark', 'text', 'om_9', '[]');
  event.run(10, 'e10', '排队的消息', 'lark', 'text', 'om_10', '[]');
  event.run(11, 'e11', '没留下记录的消息', 'lark', 'text', 'om_11', '[]');
  const decision = db.prepare('INSERT INTO decisions(connector_instance, event_id, seq, scope_key, outcome, decided_at_ms, covered_by) VALUES (?, ?, ?, ?, ?, ?, ?)');
  decision.run('lark', 'e5', 5, 's', 'silent', NOW - 9000, null);
  decision.run('lark', 'e7', 7, 's', 'delivered', NOW - 4000, null);
  decision.run('lark', 'e8', 8, 's', 'delivered', NOW - 2400, 'e9');
  decision.run('lark', 'e9', 9, 's', 'delivered', NOW - 2400, null);
  const journal = db.prepare("INSERT INTO cognition_journal(epoch, kind, at_ms, inbound_seq) VALUES (?, 'inbound', ?, ?)");
  journal.run(2, NOW - 9500, 5);
  for (const seq of [7, 8, 9, 10, 11]) journal.run(3, NOW - 5000, seq);
  db.prepare('INSERT INTO outbox(id, action, payload_json, status) VALUES (?, ?, ?, ?)')
    .run(1, 'message.reply', JSON.stringify({ content: { type: 'markdown', text: '已整理好' } }), 'SENT');
  const activity = db.prepare(`INSERT INTO activities(kind, title, summary, source_type, inbound_seq, outbox_id, status, detail_json, occurred_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  activity.run('message.received', '收到消息', '上个会话的消息', 'p2p', 5, null, 'DONE', '{}', NOW - 9500);
  activity.run('message.received', '收到消息', '帮我看下接入指南', 'p2p', 7, null, 'DONE', '{}', NOW - 5000);
  activity.run('agent.turn_started', '开始一轮', '', 'p2p', 7, null, null,
    JSON.stringify({ runtime: 'codex', input: '[chat=oc_1 source=lark message_id=om_7 event=e7 from=Ada owner=1] @Zayn 帮我看下接入指南' }), NOW - 4900);
  activity.run('agent.tool_called', '调用工具', 'mcp__personal_agent__openviking_find', 'p2p', 7, null, 'RUNNING', '{"toolName":"mcp__personal_agent__openviking_find"}', NOW - 4800);
  activity.run('delivery.sent', '已回复', '已整理好', 'p2p', 7, 1, 'SENT', '{"action":"message.reply"}', NOW - 4000);
  activity.run('agent.turn_completed', '完成一轮', '', 'p2p', 7, null, 'completed',
    '{"runtime":"codex","inboundSeqs":[7],"durationMs":6200}', NOW - 3900);
  activity.run('task.created', '交给 worker 的任务', 't1 整理接入说明', 'p2p', 7, null, null, '{"task":"t1"}', NOW - 3800);
  activity.run('task.reported', 'worker 汇报结果', 't1 done', 'p2p', 7, null, null, '{"task":"t1","state":"done"}', NOW - 3000);
  // Two messages taken up by one turn: the turn is keyed by the last seq.
  activity.run('message.received', '收到消息', '第一句', 'p2p', 8, null, 'DONE', '{}', NOW - 2600);
  activity.run('message.received', '收到消息', '第二句，一起回', 'p2p', 9, null, 'DONE', '{}', NOW - 2550);
  activity.run('agent.turn_started', '开始一轮', '', 'p2p', 9, null, null, JSON.stringify({
    runtime: 'codex', inboundSeqs: [8, 9],
    input: '[chat=oc_1 source=lark msg=om_8 event=e8 from=Bob] 第一句',
  }), NOW - 2500);
  db.prepare('INSERT INTO outbox(id, action, payload_json, status) VALUES (?, ?, ?, ?)')
    .run(2, 'message.reply', JSON.stringify({ content: { type: 'markdown', text: '两句一起回了' } }), 'SENT');
  activity.run('delivery.sent', '已回复', '两句一起回了', 'p2p', 9, 2, 'SENT', '{"action":"message.reply"}', NOW - 2400);
  activity.run('agent.turn_completed', '完成一轮', '', 'p2p', 9, null, 'completed',
    '{"runtime":"codex","inboundSeqs":[8,9],"durationMs":3000}', NOW - 2390);
  activity.run('message.received', '收到消息', '排队的消息', 'p2p', 10, null, 'PENDING', '{}', NOW - 2000);
  activity.run('message.received', '收到消息', '没留下记录的消息', 'p2p', 11, null, 'DONE', '{}', NOW - 1900);
  activity.run('agent.turn_completed', '完成一轮', '', 'p2p', 11, null, 'completed', '{"runtime":"codex","inboundSeqs":[11],"durationMs":900,"inputTokens":128000,"contextWindow":256000}', NOW - 1800);
  const task = db.prepare(`INSERT INTO tasks(id, title, status, requester_name, runtime, session_id, workdir, draft, artifacts_json,
    turns, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  task.run('t1', '整理接入说明', 'done', 'Ada', 'codex', 's1', '/tmp/t1', '已整理三项配置', '["接入说明.md"]', 1, NOW - 3800, NOW - 3000);
  task.run('t2', '检查测试结果', 'running', 'Ada', 'claude', 's2', '/tmp/t2', '', '[]', 1, NOW - 2000, NOW - 1000);
  db.prepare('UPDATE tasks SET model = ?, effort = ? WHERE id = ?').run('opus', 'xhigh', 't2');
  db.prepare('UPDATE tasks SET model = ?, effort = ? WHERE id = ?').run('', '', 't1');
  db.prepare('INSERT INTO task_inputs(task_id, role, text, created_at_ms) VALUES (?, ?, ?, ?)')
    .run('t1', 'owner', '[chat=oc_1 source=lark from=Ada] 整理首次接入步骤', NOW - 3800);
  db.prepare('INSERT INTO task_reports(task_id, state, draft, created_at_ms) VALUES (?, ?, ?, ?)').run('t1', 'done', '已整理三项配置', NOW - 3000);
  db.prepare('INSERT INTO task_report_deliveries(report_id, settled_at_ms, settled_by) VALUES (?, ?, ?)').run(1, NOW - 2900, 'reply_message');
  db.prepare('INSERT INTO chat_sources(chat_id, chat_type, name, source_ref, updated_at_ms) VALUES (?, ?, ?, ?, ?)')
    .run('oc_1', 'group', '产品讨论', 'r', NOW);
  // A group chat: two people, the bot's reply, a reaction, a card, a recalled reply.
  const said = db.prepare(`INSERT INTO connector_events(seq, event_id, content, source, message_type, sender_type, sender_id, message_id,
    mentions_json, kind, chat_id, chat_type, create_time_ms) VALUES (?, ?, ?, 'lark', ?, 'user', ?, ?, ?, 'message.created', 'oc_1', 'group', ?)`);
  said.run(20, 'e20', '@_user_1 周报发了吗', 'text', 'ou_ada', 'om_20', JSON.stringify([{ key: '@_user_1', name: 'Zayn' }]), NOW - 60_000);
  said.run(21, 'e21', '[image image_key=img_1]', 'image', 'ou_bob', 'om_21', '[]', NOW - 50_000);
  said.run(22, 'e22', '日报 {"body":{"elements":[{"tag":"markdown","content":"今天合了 3 个 PR"}]}}', 'interactive', 'ou_bob', 'om_22', '[]', NOW - 40_000);
  db.prepare(`INSERT INTO connector_events(seq, event_id, content, source, kind, chat_id, chat_type, create_time_ms)
    VALUES (23, 'e23', '[reaction OK]', 'lark', 'message.reaction.created', 'oc_1', 'group', ?)`).run(NOW - 39_000);
  const sent = db.prepare(`INSERT INTO outbox(id, action, payload_json, status, connector, chat_id, remote_message_id, created_at_ms, sent_at_ms)
    VALUES (?, ?, ?, ?, 'lark', 'oc_1', ?, ?, ?)`);
  sent.run(10, 'message.reply', JSON.stringify({ message_id: 'om_20', content: { type: 'markdown', text: '发了，链接在群公告' } }), 'SENT', 'om_r10', NOW - 55_000, NOW - 55_000);
  sent.run(11, 'message.react', JSON.stringify({ message_id: 'om_20', emoji_type: 'OK' }), 'SENT', null, NOW - 56_000, NOW - 56_000);
  sent.run(12, 'message.send', JSON.stringify({ chat_id: 'oc_1', content: { type: 'markdown', text: '发错了' } }), 'SENT', 'om_r12', NOW - 30_000, NOW - 30_000);
  sent.run(13, 'message.retract', JSON.stringify({ message_id: 'om_r12' }), 'SENT', null, NOW - 29_000, NOW - 29_000);
  sent.run(14, 'message.send', JSON.stringify({ chat_id: 'oc_1', content: { type: 'markdown', text: '没发出去' } }), 'FAILED', null, NOW - 20_000, null);
  // Deliberately mix the current message_id= tag with the legacy msg= tag so
  // console sender-name parsing keeps working on historical stored turns.
  activity.run('agent.turn_started', '开始一轮', '', 'group', 20, null, null,
    JSON.stringify({ runtime: 'codex', input: '[chat=oc_1 source=lark message_id=om_20 event=e20 from=Ada] @Zayn 周报发了吗\n[chat=oc_1 source=lark msg=om_21 event=e21 from=Bob] [图片]' }), NOW - 58_000);
  db.prepare(`INSERT INTO timers(timer_id, title, text, timezone, next_run_at_ms, schedule_json, delivery_json, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run('tm_1', '汇总当天进展', '汇总', 'Asia/Shanghai', NOW + 3_600_000,
    '{"type":"daily","time":"18:00"}', '{"mode":"owner"}', NOW);
  db.close();
}

const HEALTHY = (request, response) => {
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ status: 'degraded', activeTurns: 1, uptimeSeconds: 90,
    connectors: { lark: { state: 'running', running: true, account: 'ou_alpha_bot' }, weixin: { state: 'reconnecting', running: false, retryAt: NOW + 5000 } } }));
};

// `service`: given the console's env and its temporary root, the service the API uses.
async function withConsole(callback, { onHealth = HEALTHY, larkRunner = null, fetchImpl = undefined, apiKey = undefined, setup = undefined, service = undefined, jobs = null, readOnly = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);
  seedDatabase(path.join(dataDir, 'superagent.sqlite3'));
  const health = http.createServer((request, response) => onHealth(request, response));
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
  const env = { OV_SUPERAGENT_CONFIG: manifest, HOME: root };
  const server = await createConsoleServer({ port: 0, env, host: '127.0.0.1', ...(apiKey ? { apiKey } : {}),
    jobs, readOnly, ...(fetchImpl ? { fetchImpl } : {}), ...(setup ? { setup } : {}), ...(service ? { service: service(env, root) } : {}),
    larkReader: createLarkReader({ env, runner: larkRunner ?? (async () => ({ code: 1, stdout: '' })) }) });
  const get = async (route, headers = {}) => {
    const response = await fetch(`${server.url.replace(/\/$/, '')}${route}`, { headers });
    return { status: response.status, body: await response.json().catch(() => null), headers: response.headers };
  };
  // A POST as the client sends it: a JSON body, with the key when there is one.
  const post = async (route, body = {}, headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) }) => {
    const response = await fetch(`${server.url.replace(/\/$/, '')}${route}`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  try {
    await callback({ get, post, server, dataDir, before, manifest, root });
  } finally {
    await server.close();
    await new Promise((resolve) => health.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('mailbox health and recent mail use connector instance IDs without creating chats', async () => {
  await withConsole(async ({ get, manifest, dataDir }) => {
    const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const [agent] = config.agents;
    agent.connectors = ['lark', 'email'];
    agent.emailAccounts = ['email-work', 'email-news', 'email-idle'].map((id) => ({
      id, config: path.join(dataDir, id + '.json'),
    }));
    fs.writeFileSync(manifest, JSON.stringify(config));

    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    try {
      db.exec('ALTER TABLE connector_events ADD COLUMN connector_instance TEXT');
      const mail = db.prepare(`INSERT INTO connector_events
        (source, connector_instance, kind, content, create_time_ms, received_at_ms)
        VALUES ('email', ?, ?, '', ?, ?)`);
      const old = NOW - 8 * 86_400_000;
      mail.run('email-work', 'email.received', NOW - 5000, NOW);
      mail.run('email-work', 'email.list', null, NOW - 1000);
      mail.run('email-work', 'email.received', old, NOW);
      mail.run('email-news', 'email.received', old, old);
      const future = NOW + 365 * 86_400_000;
      mail.run('email-work', 'email.received', future, NOW - 500);
      mail.run('email-news', 'email.list', future, old);
      mail.run('email-news', 'email.received', NOW - 1000, old);
      mail.run('email-idle', 'email.received', future, future);
      // A chat-backed event must not inflate the mailbox count or last activity.
      db.prepare(`INSERT INTO connector_events
        (source, connector_instance, kind, content, chat_id, create_time_ms, received_at_ms)
        VALUES ('email', 'email-work', 'email.received', '', 'chat-1', ?, ?)`).run(NOW, NOW);
      mail.run('email-idle', 'message.reaction', NOW, NOW);
    } finally {
      db.close();
    }

    for (const page of ['channels', 'status']) {
      const { body } = await get('/api/instances/alpha/' + page);
      assert.deepEqual(body.connectors.map(({ id, state, primary }) => [id, state, primary]), [
        ['lark', 'connected', true],
        ['email-work', 'connected', false],
        ['email-news', 'restarting', false],
        ['email-idle', 'unknown', false],
      ]);
      assert.equal(body.connectors.find((item) => item.id === 'email-news').error, 'IMAP unavailable');
      assert.equal(body.connectors.find((item) => item.id === 'email-work').error, 'legacy failure');
    }
    const { body: runtime } = await get('/api/instances/alpha/runtime');
    const { body: status } = await get('/api/instances/alpha/status');
    const { primary, others } = settingsChannels(runtime, status);
    assert.equal(primary.id, 'lark');
    assert.deepEqual(others.map(({ id, state }) => [id, state]), [
      ['email-work', 'connected'], ['email-news', 'restarting'], ['email-idle', 'unknown'],
    ]);
    const offline = { id: 'email-work', state: 'offline' };
    assert.deepEqual(settingsChannels(runtime, { connectors: [primary, offline] }).others, [offline]);
    assert.deepEqual(settingsChannels(runtime, null).others, [{ id: 'email' }]);
    assert.equal((await get('/settings-channels.js')).status, 200);
    assert.equal((await get('/channel-card.js')).status, 200);
    assert.equal((await get('/dom.js')).status, 200);
    const { body: { sources, chats } } = await get('/api/instances/alpha/chats');
    assert.equal(chats.some((chat) => chat.source?.startsWith('email')), false);
    assert.equal(sources.lark.week, 5);
    assert.deepEqual(sources['email-work'], { groups: 0, direct: 0, documents: 0, week: 3, lastAt: NOW - 500 });
    assert.equal(sources['email-news'].week, 0);
    assert.equal(sources['email-news'].lastAt, NOW - 8 * 86_400_000);
    assert.equal(sources['email-idle'], undefined);
  }, { onHealth: (_, response) => response.end(JSON.stringify({
    status: 'degraded', connectors: {
      lark: { running: true },
      'email-work': { running: true, lastError: 'legacy failure' },
      'email-news': { state: 'restarting', error: 'IMAP unavailable', lastError: 'stale error' },
    },
  })) });
});

test('offline secondary channels expose only account display fields, even when a profile is missing', async () => {
  await withConsole(async ({ get, manifest, dataDir }) => {
    const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    config.agents[0].connectors = ['lark', 'telegram', 'slack', 'onebot', 'qq', 'dingtalk', 'weixin'];
    config.agents[0].channelNames = { weixin: 'Personal' };
    fs.writeFileSync(manifest, JSON.stringify(config));
    for (const [id, fields, values] of [
      ['telegram', 'bot_id', "'100'"], ['slack', 'bot_user_id', "'U200'"],
      ['qq', 'app_id', "'300'"], ['onebot', 'self_id, self_name', "'400', 'Alice'"],
    ]) {
      fs.mkdirSync(path.join(dataDir, id));
      const db = new DatabaseSync(path.join(dataDir, id, 'state.sqlite3'));
      try {
        db.exec(`CREATE TABLE account(singleton, token, ${fields});
          INSERT INTO account VALUES(1, 'private-test-value', ${values})`);
      } finally { db.close(); }
    }
    fs.writeFileSync(path.join(dataDir, 'dingtalk.json'), JSON.stringify({ robotCode: '500', clientSecret: 'private-test-value' }));
    const { body } = await get('/api/instances/alpha/channels');
    assert.deepEqual(body.connectors.slice(1).map((item) => item.account), ['100', 'U200', '400', '300', '500', null]);
    assert.equal(body.connectors.find((item) => item.id === 'onebot').nickname, 'Alice');
    assert.equal(body.connectors.at(-1).channelName, 'Personal');
    assert.doesNotMatch(JSON.stringify(body), /private-test-value/);
  }, { fetchImpl: async () => { throw new Error('offline'); } });
});

test('Weixin only uses an explicit nickname for display', async () => {
  for (const nickname of [undefined, '   ', '  Example  ']) {
    await withConsole(async ({ get, manifest }) => {
      const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      config.agents[0].connectors = ['lark', 'weixin'];
      fs.writeFileSync(manifest, JSON.stringify(config));
      const { body } = await get('/api/instances/alpha/channels');
      const weixin = body.connectors.find((item) => item.id === 'weixin');
      assert.equal(weixin.nickname, nickname?.trim() || undefined);
      assert.equal(weixin.account, 'bot-id');
      assert.equal((await get('/brand/weixin.svg')).status, 200);
    }, { onHealth: (_, response) => response.end(JSON.stringify({
      status: 'ok', connectors: { weixin: { running: true, account: 'bot-id', nickname } },
    })) });
  }
});

test('idle compaction invalidates the overview and conversation estimates until the next sample', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    const add = db.prepare('INSERT INTO activities(kind,title,detail_json,occurred_at_ms) VALUES (?,?,?,?)');
    const check = async (remaining) => {
      for (const page of ['status', 'conversation']) {
        const { body } = await get('/api/instances/alpha/' + page);
        assert.equal(body.context?.remaining ?? null, remaining, page);
      }
    };
    try {
      await check(128000);
      add.run('agent.context_compacted', '上下文已压缩', '{"runtime":"codex"}', NOW);
      await check(null);
      add.run('agent.turn_completed', '完成一轮', '{"runtime":"codex","inputTokens":1000,"contextWindow":8000}', NOW);
      await check(7000);
    } finally { db.close(); }
  });
});

test('a read-only console serves history and disables actions even with an API key', async () => {
  await withConsole(async ({ get, post }) => {
    const headers = { authorization: 'Bearer snapshot-key' };
    assert.equal((await get('/api/instances/alpha/conversation', headers)).status, 200);
    assert.equal((await get('/api/instances/alpha/tasks', headers)).body.writable, false);
    assert.deepEqual(await post('/api/instances/alpha/dsh'), {
      status: 405, body: { error: 'method_not_allowed' },
    });
    assert.equal((await post('/api/setup/sessions')).status, 405);
  }, { apiKey: 'snapshot-key', readOnly: true });
});

test('the overview reads usage alongside Router settings and prefers the live Router model', async () => {
  let liveRouter = null;
  const agentInformation = {
    runtime: 'codex', model: 'live-model',
    usage: [{
      runtime: 'codex', startedAt: NOW - 90_000, status: 'available', totalTokens: 123,
      primary: { requests: 2, input: 100, cachedInput: 90, output: 8 },
      worker: { requests: 1, input: 12, cachedInput: 8, output: 3 },
    }],
  };
  await withConsole(async ({ get, dataDir }) => {
    const url = '/api/instances/alpha/status';
    const { status, body } = await get(url);
    assert.equal(status, 200);
    assert.deepEqual(body.agentInformation, agentInformation);
    assert.equal(body.router.model, 'gpt-5.6-sol');
    assert.equal(body.router.resolvedModel, null);

    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.prepare('DELETE FROM meta WHERE key = ?').run('setting:codex_model');
    db.close();
    const { body: fallback } = await get(url);
    assert.equal(fallback.router.model, null);
    assert.equal(fallback.router.resolvedModel, 'live-model');

    liveRouter = { runtime: 'codex', resolvedModel: 'current-model', defaultEffort: 'high' };
    const { body: live } = await get(url);
    assert.equal(live.router.resolvedModel, 'current-model');
    assert.equal(live.router.defaultEffort, 'high');
    assert.equal(live.worker.resolvedModel, 'current-model');
    assert.equal(live.worker.defaultEffort, 'high');
    assert.deepEqual(live.agentInformation, agentInformation);
  }, { onHealth(request, response) {
    if (request.url !== '/api/usage' && !liveRouter) return HEALTHY(request, response);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.url === '/api/usage' ? agentInformation : { status: 'ready', router: liveRouter }));
  } });
});

test('conversation shows held group messages as context only', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec(`
      ALTER TABLE connector_events ADD COLUMN listen TEXT;
      INSERT INTO connector_events (seq, content, source, listen)
        VALUES (12, 'group update', 'lark', 'held'), (13, 'new message', 'lark', 'judge');
      INSERT INTO activities (kind, title, inbound_seq, occurred_at_ms)
        VALUES ('message.received', 'Received', 12, 1), ('message.received', 'Received', 13, 2);
      UPDATE connector_events SET listen = 'held' WHERE seq = 8;
    `);
    db.close();

    const { body } = await get('/api/instances/alpha/conversation');
    const bySeq = new Map(body.rounds.map((round) => [round.seq, round.decision]));
    assert.equal(bySeq.get(12), 'held');
    assert.equal(bySeq.get(13), 'processing');
    assert.equal(bySeq.get(5), 'silent');
    assert.equal(bySeq.get(8), 'covered');
    assert.equal(bySeq.get(10), 'queued');
  });
});

test('console reads an instance\'s status, conversation, tasks, settings, channels and timers from its database', async () => {
  await withConsole(async ({ get, dataDir, before, manifest }) => {
    const { body: list } = await get('/api/instances');
    assert.deepEqual(list.instances.map((item) => item.id), ['alpha']);
    assert.equal(list.instances[0].dataDir, undefined, 'paths stay on the server');

    const { body: status } = await get('/api/instances/alpha/status');
    assert.equal(status.routerState, 'working');
    assert.equal(status.queued, 1);
    assert.equal(status.router.runtime, 'codex');
    assert.equal(status.router.model, 'gpt-5.6-sol');
    assert.equal(status.agentInformation, null);
    assert.equal(status.context.remaining, 128000);
    assert.equal(status.tasks.waitingPreview, null);
    assert.deepEqual(status.tasks.slots, { used: 1, of: 3, reserved: 0, reservedOf: 1 });
    assert.deepEqual(status.connectors.map((item) => [item.id, item.state, item.primary]),
      [['lark', 'connected', true], ['weixin', 'reconnecting', false]]);

    const { body: conversation } = await get('/api/instances/alpha/conversation');
    assert.deepEqual(conversation.rounds.map((item) => [item.seq, item.decision]),
      [[5, 'silent'], [7, 'task'], [8, 'covered'], [9, 'reply'], [10, 'queued'], [11, 'unrecorded']]);
    const bySeq = new Map(conversation.rounds.map((item) => [item.seq, item]));
    const round = bySeq.get(7);
    assert.equal(round.text, '@Zayn 帮我看下接入指南');
    assert.deepEqual([round.source, round.sourceType, round.sourceName], ['lark', 'p2p', null]);
    assert.equal(round.sender, 'Ada');
    assert.deepEqual(round.tasks.map((task) => [task.id, task.status]), [['t1', 'done']]);
    assert.deepEqual(round.replies.map((reply) => [reply.state, reply.text]), [['sent', '已整理好']]);
    assert.equal(round.tools, 1);
    assert.equal(round.durationMs, 6200);
    // A batch: both messages were taken up by one turn and one decision.
    assert.equal(bySeq.get(8).sender, 'Bob');
    assert.equal(bySeq.get(8).group, 'seq:9');
    assert.equal(bySeq.get(9).group, 'seq:9');
    assert.equal(bySeq.get(8).runtime, 'codex', 'an earlier message of a batch is not left processing');
    assert.deepEqual(bySeq.get(9).replies.map((reply) => reply.text), ['两句一起回了']);
    // Sessions: the first message is from the previous epoch.
    assert.equal(conversation.currentEpoch, 3);
    assert.deepEqual(conversation.rounds.map((item) => item.epoch), [2, 3, 3, 3, 3, 3]);
    assert.equal(conversation.context.remaining, 128000);

    const { body: tasks } = await get('/api/instances/alpha/tasks');
    assert.deepEqual(tasks.tasks.map((task) => [task.id, task.status]), [['t2', 'running'], ['t1', 'done']]);
    assert.deepEqual(tasks.tasks.map((task) => [task.model, task.effort]), [['opus', 'xhigh'], [null, null]]);
    assert.equal(tasks.tasks.find((task) => task.id === 't1').summary, '已整理三项配置');
    assert.deepEqual(tasks.slots, { used: 1, of: 3, reserved: 0, reservedOf: 1 });
    const { body: task } = await get('/api/instances/alpha/tasks/t1');
    assert.equal(task.finalReport.draft, '已整理三项配置');
    assert.deepEqual(task.artifacts, ['接入说明.md']);
    assert.deepEqual(task.timeline.map((step) => step.kind), ['task.created', 'task.reported', 'task.report_settled']);
    assert.equal((await get('/api/instances/alpha/tasks/t9')).status, 404);
    const { body: session } = await get('/api/instances/alpha/tasks/t1/session');
    assert.equal(session.state, 'none');

    // A pinned executable takes precedence over the bundled Pi, even when missing.
    const deployment = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    deployment.env.PI_BIN = path.join(dataDir, 'missing-pi');
    deployment.env.OV_SUPERAGENT_WORKER_SLOTS = ' 16 ';
    deployment.env.OV_SUPERAGENT_WORKER_RESERVED_SLOTS = ' 0 ';
    fs.writeFileSync(manifest, JSON.stringify(deployment));
    const { body: runtime } = await get('/api/instances/alpha/runtime');
    assert.equal(runtime.runtimes.find(entry => entry.id === 'pi').available, false);
    assert.deepEqual([runtime.worker.slots, runtime.worker.reservedSlots], [16, 0]);
    for (const route of ['status', 'tasks']) {
      const { body } = await get('/api/instances/alpha/' + route);
      const counts = route === 'status' ? body.tasks.slots : body.slots;
      assert.deepEqual([counts.of, counts.reservedOf], [16, 0]);
    }
    assert.equal(runtime.router.runtime, 'codex');
    assert.equal(runtime.basics.workspace, path.join('~', 'ws'));
    assert.deepEqual(runtime.basics.soul, { kind: 'default', uri: null });
    assert.equal(runtime.basics.ov, null, 'no OpenViking config, no source');
    assert.equal(runtime.scheduler, 'workers');

    const { body: channels } = await get('/api/instances/alpha/channels');
    assert.equal(channels.chats, undefined, 'groups come from Lark, not from the database');
    assert.deepEqual(channels.connectors.map((item) => [item.id, item.account]), [['lark', 'ou_alpha_bot'], ['weixin', null]]);

    const { body: timers } = await get('/api/instances/alpha/timers');
    assert.equal(timers.storage, 'sqlite');
    assert.deepEqual(timers.timers.map((timer) => [timer.title, timer.schedule.type, timer.delivery.mode]), [['汇总当天进展', 'daily', 'owner']]);

    // No OpenViking config: the local record still shows, without a sync table yet.
    const { body: ov } = await get('/api/instances/alpha/openviking');
    assert.equal(ov.inputMemory.matched, 0);
    const { inputMemory, ...memory } = ov;
    assert.deepEqual(memory, { state: 'not_configured', sync: null, attached: [], stored: null, soul: { kind: 'default', uri: null, readable: true } });

    assert.equal(fs.statSync(path.join(dataDir, 'superagent.sqlite3')).mtimeMs, before, 'the console never writes');
  });
});

test('report handling, outbox receipts, and input rounds use their own records', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    try {
      db.exec(`ALTER TABLE task_inputs ADD COLUMN round INTEGER;
        UPDATE task_inputs SET round = 4 WHERE task_id = 't1';
        ALTER TABLE task_report_deliveries ADD COLUMN outbox_id INTEGER;
        ALTER TABLE outbox ADD COLUMN updated_at_ms INTEGER;
        UPDATE task_report_deliveries SET outbox_id = 1 WHERE report_id = 1`);
      const task = async () => (await get('/api/instances/alpha/tasks/t1')).body;
      const update = db.prepare('UPDATE outbox SET status = ?, updated_at_ms = ?, sent_at_ms = ? WHERE id = 1');
      for (const [state, receipt] of [['PENDING', null], ['UNCERTAIN', 'task.report_uncertain'], ['FAILED', 'task.report_failed'], ['SENT', 'task.report_sent']]) {
        update.run(state, NOW, state === 'SENT' ? NOW : null);
        const result = await task();
        assert.equal(result.inputs[0].round, 4);
        assert.deepEqual(result.timeline.filter(({ kind }) => kind.startsWith('task.report_')).map(({ kind, at }) => [kind, at]),
          [['task.report_queued', NOW - 2900], ...(receipt ? [[receipt, NOW]] : [])]);
      }
      for (const [action, kind] of [['stay_silent', 'task.report_silent'], ['unrelayed', 'task.unrelayed'], ['handed_back', 'task.report_handed_back']]) {
        db.prepare('UPDATE task_report_deliveries SET outbox_id = NULL, settled_by = ?').run(action);
        const result = await task();
        assert.equal(result.timeline.at(-1).kind, kind);
        if (action === 'handed_back') assert.equal(result.finalReport, null);
      }
      db.exec("UPDATE decisions SET covered_by = NULL WHERE seq = 8");
      const conversation = (await get('/api/instances/alpha/conversation')).body;
      assert.equal(conversation.rounds.find(({ seq }) => seq === 8).decision, 'recorded');
    } finally { db.close(); }
  });
});

test('console lists every chat of a channel and shows one chat\'s messages', async () => {
  await withConsole(async ({ get, dataDir, before }) => {
    const list = await get('/api/instances/alpha/chats');
    assert.equal(list.status, 200);
    const group = list.body.chats.find((chat) => chat.id === 'oc_1');
    assert.equal(group.name, '产品讨论');
    assert.equal(group.type, 'group');
    assert.equal(group.received, 3, 'reactions are not messages');
    assert.equal(group.sent, 2, 'a failed send is not counted');
    assert.equal(group.preview, '发错了');
    assert.equal(group.previewFromBot, true);
    assert.deepEqual(list.body.sources.lark, { groups: 1, direct: 0, documents: 0, week: 5, lastAt: NOW - 30_000 });

    const chat = await get('/api/instances/alpha/chats/oc_1');
    assert.equal(chat.status, 200);
    assert.equal(chat.body.name, '产品讨论');
    assert.deepEqual(chat.body.messages.map((message) => message.text),
      ['@Zayn 周报发了吗', '发了，链接在群公告', '[图片]', '[卡片] 日报\n今天合了 3 个 PR', '发错了']);
    const [ask, reply, image, , recalled] = chat.body.messages;
    assert.equal(ask.sender, 'Ada');
    assert.deepEqual(ask.reactions, ['OK']);
    assert.equal(reply.from, 'bot');
    assert.equal(reply.reply, true);
    assert.equal(image.sender, 'Bob');
    assert.equal(chat.body.messages[3].sender, 'Bob', 'a sender named once is named on every message');
    assert.equal(recalled.recalled, true);
    assert.equal(chat.body.nextBefore, null);

    const page = await get(`/api/instances/alpha/chats/oc_1?before=${NOW - 45_000}`);
    assert.deepEqual(page.body.messages.map((message) => message.text), ['@Zayn 周报发了吗', '发了，链接在群公告', '[图片]']);

    assert.equal((await get('/api/instances/alpha/chats/oc_missing')).status, 404);
    assert.equal((await get('/api/instances/alpha/chats/..%2Fetc')).status, 404);
    assert.equal((await get('/api/instances/alpha/chats/oc_1?before=x')).status, 400);
    assert.equal(fs.statSync(path.join(dataDir, 'superagent.sqlite3')).mtimeMs, before, 'reading never writes');
  });
});

test('console reads the activity trace, a page at a time, live after an id, and one message\'s turn', async () => {
  await withConsole(async ({ get, dataDir, before }) => {
    const all = await get('/api/instances/alpha/activity');
    assert.equal(all.status, 200);
    const kinds = all.body.activities.map((row) => row.kind);
    assert.ok(kinds.includes('agent.tool_called'));
    assert.deepEqual(all.body.activities.map((row) => row.id), [...all.body.activities.map((row) => row.id)].sort((a, b) => a - b), 'oldest first');
    const tool = all.body.activities.find((row) => row.kind === 'agent.tool_called');
    assert.equal(tool.detail.toolName, 'mcp__personal_agent__openviking_find');

    const last = all.body.activities.at(-1).id;
    assert.deepEqual((await get(`/api/instances/alpha/activity?after=${last}`)).body.activities, []);
    const tail = await get(`/api/instances/alpha/activity?after=${last - 1}`);
    assert.deepEqual(tail.body.activities.map((row) => row.id), [last]);

    // The turn that took seq 7 up: its message through its turn_completed.
    const turn = await get('/api/instances/alpha/activity?seq=7');
    assert.deepEqual(turn.body.activities.map((row) => row.kind),
      ['message.received', 'agent.turn_started', 'agent.tool_called', 'delivery.sent', 'agent.turn_completed']);
    // A message answered in a batch: the window starts at the turn that took it up.
    const batch = await get('/api/instances/alpha/activity?seq=8');
    assert.equal(batch.body.activities.at(-1).kind, 'agent.turn_completed');
    assert.ok(batch.body.activities.some((row) => row.kind === 'agent.turn_started'));
    assert.equal((await get('/api/instances/alpha/activity?seq=999')).body.focus.missing, true);

    assert.equal((await get('/api/instances/alpha/activity?before=x')).status, 400);
    assert.equal((await get('/api/instances/alpha/activity?before=3&after=1')).status, 400);
    assert.equal(fs.statSync(path.join(dataDir, 'superagent.sqlite3')).mtimeMs, before, 'reading never writes');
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
    assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal((await fetch(`${server.url}brand/lark.svg`)).status, 200);
    assert.equal((await fetch(`${server.url}brand/email.svg`)).status, 200);
    // Every runtime brand mark registered in console.js is shipped and served cleanly.
    const consoleSource = fs.readFileSync(new URL('../console/console.js', import.meta.url), 'utf8');
    const brandMapMatch = consoleSource.match(/const RUNTIME_BRANDS = new Map\(\[([\s\S]*?)\]\);/);
    assert.ok(brandMapMatch, 'RUNTIME_BRANDS map should be defined in console.js');
    const runtimeBrands = [...brandMapMatch[1].matchAll(/\['([^']+)',\s*'([^']+)'\]/g)]
      .map(([, id, asset]) => ({ id, asset }));
    assert.ok(runtimeBrands.some((entry) => entry.id === 'deerflow' && entry.asset === 'deerflow.svg'),
      'RUNTIME_BRANDS should register deerflow.svg for deerflow');
    for (const { id, asset } of runtimeBrands) {
      const res = await fetch(`${server.url}brand/${asset}`);
      assert.equal(res.status, 200, `brand/${asset} for runtime ${id} should return 200`);
      if (asset.endsWith('.svg')) {
        assert.match(res.headers.get('content-type') || '', /image\/svg\+xml/);
        const svg = await res.text();
        assert.ok(svg.includes('<svg'), `brand/${asset} should contain <svg`);
      } else {
        assert.match(res.headers.get('content-type') || '', /image\/png/);
        assert.ok((await res.arrayBuffer()).byteLength > 0, `brand/${asset} should be non-empty`);
      }
    }
    // What `curl http://127.0.0.1:3737/ready` probes.
    assert.equal(DEFAULT_CONSOLE_PORT, 3737);
    assert.equal((await get('/ready')).status, 200);
    assert.equal((await fetch(`${server.url}brand/nope.svg`)).status, 404);
    assert.equal((await get('/api/instances/alpha/status/lark')).status, 404);
  });
});

function larkCli(responses) {
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    const key = args.includes('+chat-list') ? 'chats' : 'bot';
    const answer = responses[key];
    if (answer instanceof Error) return { code: 1, timedOut: answer.message === 'timeout', stdout: '' };
    return { code: answer.ok === false ? 1 : 0, stdout: JSON.stringify(answer) };
  };
  return { runner, calls };
}

test('console reads the Lark bot and its groups with the instance profile, and tells no access from none', async () => {
  const { runner, calls } = larkCli({
    bot: { ok: true, data: { bot: { app_name: 'Alpha Bot', avatar_url: 'https://s1-imfile.feishucdn.com/a.png' } } },
    chats: { ok: true, data: { chats: [{ chat_id: 'oc_1', name: '产品讨论', avatar: 'https://s1-imfile.feishucdn.com/c.png' },
      { chat_id: 'oc_2', name: '发布通知', avatar: 'https://evil.example/x.png' }], has_more: false } },
  });
  const realFetch = globalThis.fetch;
  const fetched = [];
  const fetchImpl = async (url, options) => {
    if (String(url).startsWith('https://')) {
      fetched.push(String(url));
      return new Response(Buffer.from('PNG'), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    return realFetch(url, options);
  };
  await withConsole(async ({ get, server }) => {
    const { body } = await get('/api/instances/alpha/channels/lark');
    assert.equal(body.bot.name, 'Alpha Bot');
    assert.equal(body.chats.state, 'ok');
    assert.deepEqual(body.chats.items.map((chat) => [chat.name, chat.avatar]), [['产品讨论', true], ['发布通知', false]]);
    assert.doesNotMatch(JSON.stringify(body), /https:|cli_alpha/, 'no avatar URL or profile reaches the page');
    assert.ok(calls.every((args) => args[0] === '--profile' && args[1] === 'cli_alpha' && args.includes('bot')));
    await get('/api/instances/alpha/channels/lark');
    assert.equal(calls.length, 2, 'a second read within a minute is cached');

    const avatar = await fetch(`${server.url}api/instances/alpha/channels/lark/avatar?chat=oc_1`);
    assert.equal(avatar.status, 200);
    assert.equal(avatar.headers.get('content-type'), 'image/png');
    assert.equal(avatar.headers.get('cache-control'), 'private, max-age=300');
    assert.match(avatar.headers.get('vary') ?? '', /\bauthorization\b/i);
    assert.equal((await fetch(`${server.url}api/instances/alpha/channels/lark/avatar?chat=oc_2`)).status, 404, 'only Lark CDN avatars are fetched');
    assert.deepEqual(fetched, ['https://s1-imfile.feishucdn.com/c.png']);
  }, { larkRunner: runner, fetchImpl });

  const forbidden = larkCli({
    bot: { ok: true, data: { app_name: 'Alpha Bot' } },
    chats: { ok: false, error: { type: 'authorization', subtype: 'permission_denied', message: 'secret detail' } },
  });
  await withConsole(async ({ get }) => {
    const { body } = await get('/api/instances/alpha/channels/lark');
    assert.equal(body.chats.state, 'forbidden');
    assert.deepEqual(body.chats.items, []);
    assert.doesNotMatch(JSON.stringify(body), /secret detail/);
  }, { larkRunner: forbidden.runner });

  const failing = larkCli({ bot: new Error('timeout'), chats: new Error('timeout') });
  await withConsole(async ({ get }) => {
    const { body } = await get('/api/instances/alpha/channels/lark');
    assert.equal(body.chats.state, 'failed');
    assert.equal(body.bot, null);
  }, { larkRunner: failing.runner });
});

test('console says why an instance\'s health could not be read', async () => {
  const cases = [
    [(request, response) => { response.writeHead(503, { 'content-type': 'application/json' }); response.end('{"status":"unhealthy","connectors":{}}'); },
      { failure: null, status: 'unhealthy', httpStatus: 503 }],
    [(request, response) => { response.writeHead(401); response.end(); }, { failure: 'unauthorized', status: null, httpStatus: 401 }],
    [(request, response) => { response.writeHead(200, { 'content-type': 'text/plain' }); response.end('ok'); }, { failure: 'malformed', status: null, httpStatus: 200 }],
    [(request, response) => { request.socket.destroy(); }, { failure: 'network', status: null, httpStatus: null }],
  ];
  for (const [onHealth, expected] of cases) {
    await withConsole(async ({ get }) => {
      const { body } = await get('/api/instances/alpha/status');
      assert.deepEqual({ failure: body.service.failure, status: body.service.status, httpStatus: body.service.httpStatus }, expected);
      if (expected.failure && expected.failure !== 'network') assert.equal(body.routerState, 'unknown');
    }, { onHealth });
  }
});

test('the client reads every route, and the frontend directory can be replaced', async () => {
  const { createConsoleClient } = await import('../console/client.js');
  await withConsole(async ({ server, dataDir }) => {
    const client = createConsoleClient({ baseUrl: server.url.replace(/\/$/, '') });
    const { instances } = await client.instances();
    const alpha = client.instance(instances[0].id);
    assert.equal((await alpha.status()).instance.id, 'alpha');
    assert.equal((await alpha.runtime()).basics.id, 'alpha');
    const conversation = await alpha.conversation();
    assert.equal((await alpha.conversation({ before: conversation.rounds[1].id })).rounds.length, 1);
    const firstMessage = conversation.rounds[0];
    assert.notEqual(firstMessage.seq, firstMessage.id, 'message sequence and receipt activity id are distinct');
    const focused = await alpha.conversation({ seq: firstMessage.seq });
    assert.deepEqual(focused.rounds.map(({ seq }) => seq), [firstMessage.seq]);
    assert.equal(await alpha.conversation({ seq: 999_999 }), null);
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    try {
      db.exec(`ALTER TABLE connector_events ADD COLUMN connector_instance TEXT DEFAULT 'lark';
        ALTER TABLE activities ADD COLUMN turn_id TEXT;
        ALTER TABLE outbox ADD COLUMN inbound_seq INTEGER;
        ALTER TABLE task_inputs ADD COLUMN seq INTEGER;
        ALTER TABLE task_inputs ADD COLUMN round INTEGER;
        ALTER TABLE task_rounds ADD COLUMN origin_seq INTEGER;
        ALTER TABLE tasks ADD COLUMN origin_seq INTEGER;
        ALTER TABLE tasks ADD COLUMN round INTEGER;
        ALTER TABLE tasks ADD COLUMN leads TEXT;`);
      db.prepare("DELETE FROM activities WHERE kind = 'message.received' AND inbound_seq = ?").run(firstMessage.seq);
      await assert.rejects(alpha.conversation({ seq: firstMessage.seq }), { code: 'conversation_trace_unavailable' });
      assert.equal((await alpha.reviewCase({ seq: firstMessage.seq })).anchor.seq, firstMessage.seq);
    } finally { db.close(); }
    assert.equal((await alpha.activity({ seq: 7 })).focus.seq, 7);
    assert.equal((await alpha.tasks()).tasks.length, 2);
    assert.equal((await alpha.task('t1')).id, 't1');
    assert.equal((await alpha.taskSession('t1')).state, 'none');
    assert.equal((await alpha.channels()).connectors.length, 2);
    assert.equal((await alpha.lark()).chats.state, 'failed');
    await assert.rejects(alpha.larkAvatar('oc_1'), { status: 404 });
    assert.equal((await alpha.chats()).chats.length, 1);
    assert.equal((await alpha.chat('oc_1', { before: NOW - 45_000 })).messages.length, 3);
    assert.equal((await alpha.openviking()).state, 'not_configured');
    assert.equal((await alpha.timers()).timers.length, 1);
    await assert.rejects(alpha.task('t9'), { status: 404, code: 'task_not_found' });
    await assert.rejects(alpha.chat('oc_missing'), { status: 404, code: 'chat_not_found' });
    await assert.rejects(client.instance('beta').status(), { status: 404, code: 'instance_not_found' });

    // The page's own files, and index.html for a path that is one of its pages.
    assert.match((await fetch(`${server.url}client.js`)).headers.get('content-type'), /javascript/);
    const page = await fetch(`${server.url}tasks/t1`);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal((await fetch(`${server.url}..%2f..%2fpackage.json`)).status, 404);
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-frontend-'));
  fs.writeFileSync(path.join(root, 'index.html'), '<p>another frontend</p>');
  const server = await createConsoleServer({ port: 0, env: { HOME: root, OV_SUPERAGENT_CONSOLE_PUBLIC_DIR: root } });
  try {
    assert.equal(await (await fetch(server.url)).text(), '<p>another frontend</p>');
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('with an API key the API needs it as a Bearer token, from any host, and the page stays open', async () => {
  const { createConsoleClient } = await import('../console/client.js');
  const apiKey = 'k'.repeat(32);
  const lark = larkCli({
    bot: { ok: true, data: { bot: { app_name: 'Alpha Bot', avatar_url: 'https://s1-imfile.feishucdn.com/a.png' } } },
    chats: { ok: true, data: { chats: [], has_more: false } },
  });
  const realFetch = globalThis.fetch;
  const fetchImpl = async (url, options) => (String(url).startsWith('https://')
    ? new Response(Buffer.from('PNG'), { status: 200, headers: { 'content-type': 'image/png' } }) : realFetch(url, options));
  await withConsole(async ({ get, server }) => {
    const refused = await get('/api/instances');
    assert.equal(refused.status, 401);
    assert.deepEqual(refused.body, { error: 'unauthorized' });
    assert.equal(refused.headers.get('www-authenticate'), 'Bearer');
    assert.equal((await get('/api/instances', { authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await get('/api/instances', { authorization: apiKey })).status, 401);
    assert.equal((await get('/api/instances/alpha/channels/lark/avatar')).status, 401);
    assert.equal((await get('/api/instances', { authorization: `Bearer ${apiKey}` })).status, 200);

    // What a browser needs before it has the key.
    assert.equal((await fetch(server.url)).status, 200);
    assert.equal((await fetch(`${server.url}client.js`)).status, 200);
    assert.deepEqual((await get('/ready')).body, { status: 'ready' });

    // Reached by another name: the key, not the address, is what lets a request in.
    const named = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.port, path: '/api/instances',
        headers: { host: 'console.example:8443', authorization: `Bearer ${apiKey}` } },
      (response) => { response.resume(); resolve(response.statusCode); }).on('error', reject);
    });
    assert.equal(named, 200);

    const base = server.url.replace(/\/$/, '');
    await assert.rejects(createConsoleClient({ baseUrl: base }).instances(), { status: 401, code: 'unauthorized' });
    const client = createConsoleClient({ baseUrl: base, apiKey: () => apiKey });
    const alpha = client.instance((await client.instances()).instances[0].id);
    assert.equal((await alpha.status()).instance.id, 'alpha');
    await alpha.lark();
    assert.equal((await alpha.larkAvatar()).type, 'image/png');
  }, { apiKey, larkRunner: lark.runner, fetchImpl });
});

test('the key and the listen address come from the environment or secrets.env', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-access-'));
  try {
    assert.deepEqual(consoleAccess({ HOME: home }), { apiKey: null, host: '127.0.0.1' });
    fs.mkdirSync(path.join(home, '.ov-superagent'));
    fs.writeFileSync(path.join(home, '.ov-superagent', 'secrets.env'), `OV_SUPERAGENT_CONSOLE_API_KEY=${'s'.repeat(32)}\n`);
    assert.deepEqual(consoleAccess({ HOME: home }), { apiKey: 's'.repeat(32), host: '0.0.0.0' });
    assert.deepEqual(consoleAccess({ HOME: home, OV_SUPERAGENT_CONSOLE_HOST: '127.0.0.1', OV_SUPERAGENT_CONSOLE_API_KEY: 'e'.repeat(32) }),
      { apiKey: 'e'.repeat(32), host: '127.0.0.1' });
    // Never beyond this machine without a key.
    await assert.rejects(createConsoleServer({ port: 0, env: { HOME: fs.mkdtempSync(path.join(home, 'empty-')) }, host: '0.0.0.0' }),
      /OV_SUPERAGENT_CONSOLE_API_KEY/);
    const open = await createConsoleServer({ port: 0, env: { HOME: home } });
    try {
      assert.equal(open.server.address().address, '0.0.0.0');
      assert.equal((await fetch(`${open.url}api/instances`)).status, 401);
    } finally {
      await open.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// A setup of two questions, in place of the CLI's: what the routes carry is the same.
function fakeSetup({ idleMs = 60_000, onStart } = {}) {
  return createSetupSessions({
    idleMs,
    run: async ({ language, target }) => {
      onStart?.(language, target);
      const prompter = new WebPrompter();
      const done = (async () => {
        try {
          const name = await prompter.text('机器人名字', { validate: (value) => (value ? null : '名字不能为空') });
          if (!await prompter.confirm('保存并启动？')) return { state: 'stopped' };
          prompter.success(`${name} 已就绪`);
          return { state: 'done' };
        } catch (error) {
          return error.name === 'PromptAborted' ? { state: 'cancelled' } : { state: 'failed', error: error.message };
        }
      })();
      return { prompter, done };
    },
  });
}

test('setup is closed on a console without an API key, and the read-only routes take no POST', async () => {
  await withConsole(async ({ get, post }) => {
    assert.deepEqual((await get('/api/setup')).body, { writable: false, session: null });
    assert.deepEqual(await post('/api/setup/sessions'), { status: 403, body: { error: 'api_key_required' } });
    assert.equal((await post('/api/instances')).status, 405);
  }, { setup: fakeSetup() });
});

test('a setup runs from the page: started once, polled by version, answered, and its end stays readable', async () => {
  const key = 'k'.repeat(24);
  const auth = { authorization: `Bearer ${key}` };
  await withConsole(async ({ get, post }) => {
    assert.deepEqual((await get('/api/setup', auth)).body, { writable: true, session: null });
    assert.equal((await post('/api/setup/sessions', {}, { 'content-type': 'application/json' })).status, 401, 'a POST needs the key too');
    assert.deepEqual(await post('/api/setup/sessions', 'name=x', { ...auth, 'content-type': 'application/x-www-form-urlencoded' }),
      { status: 400, body: { error: 'invalid_body' } });

    const started = (await post('/api/setup/sessions')).body;
    assert.equal(started.state, 'running');
    assert.equal(started.question.label, '机器人名字');
    assert.equal((await post('/api/setup/sessions')).body.id, started.id, 'one setup at a time: the second start joins it');
    const at = `/api/setup/sessions/${started.id}`;
    assert.deepEqual((await get(`${at}?version=${started.version}`, auth)).body, { id: started.id, state: 'running', version: started.version, unchanged: true });

    // Refused by the question: it stays open and says why.
    const refused = (await post(`${at}/answer`, { question: started.question.id, value: '' })).body;
    assert.equal(refused.question.error, '名字不能为空');
    assert.ok(refused.version > started.version);
    const next = (await post(`${at}/answer`, { question: started.question.id, value: '小维' })).body;
    assert.deepEqual([next.question.type, next.question.label], ['confirm', '保存并启动？']);
    assert.deepEqual(await post(`${at}/answer`, { question: started.question.id, value: '又一次' }), { status: 409, body: { error: 'not_open' } });
    assert.deepEqual(await post(`${at}/answer`, ['x']), { status: 400, body: { error: 'invalid_body' } });
    await post(`${at}/answer`, { question: next.question.id, value: true });

    const ended = (await get(at, auth)).body;
    assert.equal(ended.state, 'done');
    assert.deepEqual(ended.entries.map((entry) => [entry.kind, entry.text]), [['answer', '小维'], ['answer', '是'], ['success', '小维 已就绪']]);
    assert.equal((await get('/api/setup', auth)).body.session.state, 'done');
    assert.deepEqual(await post(`${at}/answer`, { question: 'q9', value: 'x' }), { status: 404, body: { error: 'setup_not_found' } });
    assert.equal((await get('/api/setup/sessions/0000000000000000', auth)).status, 404);

    // The next start is a new setup; cancelling it ends it.
    const again = (await post('/api/setup/sessions')).body;
    assert.notEqual(again.id, started.id);
    await post(`/api/setup/sessions/${again.id}/cancel`);
    assert.equal((await get(`/api/setup/sessions/${again.id}`, auth)).body.state, 'cancelled');
  }, { apiKey: key, setup: fakeSetup() });
});

test('the client runs a setup: state, start, read by version, answer, cancel, and the errors by code', async () => {
  const { createConsoleClient } = await import('../console/client.js');
  const apiKey = 'k'.repeat(24);
  await withConsole(async ({ server }) => {
    const client = createConsoleClient({ baseUrl: server.url.replace(/\/$/, ''), apiKey });
    assert.deepEqual(await client.setup.state(), { writable: true, session: null });
    const session = await client.setup.start();
    assert.equal((await client.setup.read(session.id, { version: session.version })).unchanged, true);
    const next = await client.setup.answer(session.id, { question: session.question.id, value: '小维' });
    assert.equal(next.question.type, 'confirm');
    await assert.rejects(client.setup.answer(session.id, { question: session.question.id, value: 'x' }), { status: 409, code: 'not_open' });
    await client.setup.cancel(session.id);
    assert.equal((await client.setup.read(session.id)).state, 'cancelled');
    await assert.rejects(client.setup.read('0000000000000000'), { status: 404, code: 'setup_not_found' });
  }, { apiKey, setup: fakeSetup() });
  await withConsole(async ({ server }) => {
    await assert.rejects(createConsoleClient({ baseUrl: server.url.replace(/\/$/, '') }).setup.start(), { status: 403, code: 'api_key_required' });
  }, { setup: fakeSetup() });
});

test('a new wizard uses the requested language and an existing session keeps its language', async () => {
  const languages = [];
  const apiKey = 'k'.repeat(24);
  const { createConsoleClient } = await import('../console/client.js');
  await withConsole(async ({ server }) => {
    const client = createConsoleClient({ baseUrl: server.url.replace(/\/$/, ''), apiKey });
    await assert.rejects(client.setup.start('de'), { status: 400, code: 'invalid_language' });
    const first = await client.setup.start('en');
    assert.equal((await client.setup.start('zh')).id, first.id);
    await client.setup.cancel(first.id);
    const second = await client.setup.start('zh');
    await client.setup.cancel(second.id);
    assert.deepEqual(languages, ['en', 'zh']);
  }, { apiKey, setup: fakeSetup({ onStart: (language) => languages.push(language) }) });
});

test('the page starts a setup on one instance, to change or to remove it', async () => {
  const targets = [];
  const apiKey = 'k'.repeat(24);
  const { createConsoleClient } = await import('../console/client.js');
  await withConsole(async ({ server }) => {
    const client = createConsoleClient({ baseUrl: server.url.replace(/\/$/, ''), apiKey });
    for (const target of [{}, { change: 1 }, { change: 'alpha', remove: 'alpha' }, { start: 'alpha' }, 'alpha']) {
      await assert.rejects(client.setup.start('zh', target), { status: 400, code: 'invalid_target' });
    }
    for (const target of [{ change: 'alpha' }, { remove: 'beta' }, undefined]) await client.setup.cancel((await client.setup.start('zh', target)).id);
    assert.deepEqual(targets, [{ change: 'alpha' }, { remove: 'beta' }, null]);
  }, { apiKey, setup: fakeSetup({ onStart: (language, target) => targets.push(target) }) });
});

test('a setup whose page went away is cancelled', async () => {
  const sessions = fakeSetup({ idleMs: 20 });
  const { id } = await sessions.start();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(sessions.latest().state, 'cancelled');
  assert.equal(sessions.answer(id, { question: 'q1', value: 'x' }), null);
});

// An install directory with two releases, `current` on the newer, and a pm2
// whose list is `apps`; `jobs` stands in for the console's job runner.
function fakeService({ apps, jobs = null }) {
  return (env, root) => {
    const base = path.join(root, '.ov-superagent');
    for (const version of ['0.5.6', '0.5.7']) {
      fs.mkdirSync(path.join(base, 'releases', version, 'packages', 'daemon', 'src'), { recursive: true });
      fs.writeFileSync(path.join(base, 'releases', version, 'release.json'), JSON.stringify({ version: `${version}-preview` }));
    }
    fs.symlinkSync(path.join(base, 'releases', '0.5.7'), path.join(base, 'current'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(base, 'pm2', 'logs'), { recursive: true });
    return createService({
      env: { ...env, PM2_HOME: path.join(base, 'pm2') }, jobs, releaseLink: path.join(base, 'current'), listMs: 0,
      execFileImpl: async (_command, args) => {
        assert.deepEqual(args, ['jlist']);
        const list = apps(base);
        if (list === null) throw new Error('pm2 is not answering');
        return { stdout: JSON.stringify(list) };
      },
    });
  };
}

function fakeJobs() {
  const records = [];
  const jobs = {
    asked: [],
    refuse: null,
    hold: null,
    records,
    start(action, target) {
      if (action === 'upgrade' && jobs.upgradeAvailable === false) return { refused: 'upgrade_unavailable' };
      if (jobs.refuse) return { refused: jobs.refuse };
      jobs.asked.push([action, target]);
      const job = { id: `job-${records.length + 1}`, action, target, status: 'running', ...(action === 'upgrade' ? { phase: 'publishing' } : {}),
        error: null, result: null, createdAt: new Date(NOW).toISOString(), finishedAt: null };
      records.push(job);
      return { job };
    },
    list: () => records,
    busy: () => jobs.hold ?? records.find((job) => job.status === 'running')?.id ?? null,
  };
  return jobs;
}

test('the release an instance runs is found when the install directory is reached through a link', { skip: process.platform === 'win32' }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-console-')));
  try {
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'home'), 'dir');
    // pm2 reports the real path of the script; the console knows its install directory through the link.
    const service = fakeService({ apps: () => [{ name: 'superagent-alpha', pm2_env: { status: 'online', pm_uptime: NOW,
      pm_exec_path: path.join(root, 'real', '.ov-superagent', 'releases', '0.5.6', 'packages', 'daemon', 'src', 'main.mjs') } }] })({}, path.join(root, 'home'));
    const { process: running, installed } = await service.read({ id: 'alpha' });
    assert.deepEqual([running.version, installed.version], ['0.5.6-preview', '0.5.7-preview']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('console shows an instance as a process: pm2\'s state, the release it runs next to the one installed, and its last job', async () => {
  const jobs = fakeJobs();
  let list = (base) => [{ name: 'superagent-alpha', pm2_env: { status: 'online', pm_uptime: NOW - 60_000, restart_time: 3,
    pm_exec_path: path.join(base, 'releases', '0.5.6', 'packages', 'daemon', 'src', 'main.mjs') } },
  { name: 'superagent-other', pm2_env: { status: 'stopped' } }];
  await withConsole(async ({ get }) => {
    assert.deepEqual((await get('/api/instances/alpha/service')).body, {
      writable: false, controllable: true, upgradeAvailable: true,
      process: { state: 'online', since: NOW - 60_000, restarts: 3, version: '0.5.6-preview' },
      installed: { version: '0.5.7-preview' }, job: null, busy: null,
    });

    // Its own running job, then how it ended; a job for another instance only keeps this one from acting.
    jobs.records.push({ id: 'job-1', action: 'upgrade', target: 'all', status: 'running', phase: 'rolling', error: null, result: null,
      createdAt: new Date(NOW).toISOString(), finishedAt: null });
    let { body } = await get('/api/instances/alpha/service');
    assert.deepEqual(body.job, { id: 'job-1', action: 'upgrade', all: true, status: 'running', phase: 'rolling', createdAt: NOW, finishedAt: null, error: null, result: null });
    assert.equal(body.busy, null);
    Object.assign(jobs.records[0], { status: 'succeeded', finishedAt: new Date(NOW + 5000).toISOString(),
      result: { apps: ['superagent-alpha', 'superagent-beta'], skipped: ['superagent-alpha'], upgraded: ['superagent-beta'], version: '0.5.7-preview',
        release: '/home/someone/.ov-superagent/releases/0.5.7', published: true, restartsConsole: true, notified: ['beta'] } });
    ({ body } = await get('/api/instances/alpha/service'));
    assert.deepEqual(body.job.result, { version: '0.5.7-preview', unchanged: true, published: true, skippedOlder: false, staleVersion: null, restartsConsole: true });
    assert.equal(body.job.phase, null);
    jobs.records.push({ id: 'job-2', action: 'restart', target: 'beta', status: 'running', error: null, result: null, createdAt: new Date(NOW).toISOString(), finishedAt: null });
    ({ body } = await get('/api/instances/alpha/service'));
    assert.equal(body.job.id, 'job-1');
    assert.equal(body.busy, 'job');
    jobs.records.pop();
    jobs.hold = 'restarting';
    assert.equal((await get('/api/instances/alpha/service')).body.busy, 'restarting');
    jobs.hold = null;

    // A failed job says why, without a secret a tool may have printed.
    jobs.records.push({ id: 'job-3', action: 'restart', target: 'alpha', status: 'failed', result: null, createdAt: new Date(NOW).toISOString(),
      finishedAt: new Date(NOW).toISOString(), error: `superagent-alpha is not online (status=errored, error_log=/home/someone/.ov-superagent/pm2/logs/superagent-alpha-error.log) ARK_API_KEY=sk-abcdefghijklmnop ${'x'.repeat(900)}` });
    ({ body } = await get('/api/instances/alpha/service'));
    assert.equal(body.job.status, 'failed');
    assert.match(body.job.error, /^superagent-alpha is not online \(status=errored\) ARK_API_KEY=\[REDACTED\]/);
    assert.equal(body.job.error.length, 600);

    // Known only through `current`, not in pm2's list, and a pm2 that does not answer.
    list = (base) => [{ name: 'superagent-alpha', pm2_env: { status: 'errored', restart_time: 15, pm_exec_path: path.join(base, 'current', 'packages', 'daemon', 'src', 'main.mjs') } }];
    assert.deepEqual((await get('/api/instances/alpha/service')).body.process, { state: 'errored', since: null, restarts: 15, version: null });
    list = () => [];
    assert.deepEqual((await get('/api/instances/alpha/service')).body.process, { state: 'absent', since: null, restarts: 0, version: null });
    list = () => null;
    assert.equal((await get('/api/instances/alpha/service')).body.process.state, 'unknown');
    assert.equal((await get('/api/instances/beta/service')).status, 404);
  }, { service: fakeService({ apps: (base) => list(base), jobs }) });
});

test('a console without automatic upgrades keeps process controls and rejects web upgrades', async () => {
  const jobs = fakeJobs();
  jobs.upgradeAvailable = false;
  await withConsole(async ({ get, post }) => {
    const { body } = await get('/api/instances/alpha/service', { authorization: `Bearer ${'k'.repeat(24)}` });
    assert.equal(body.controllable, true);
    assert.equal(body.upgradeAvailable, false);
    assert.deepEqual(await post('/api/instances/alpha/service/upgrade'), { status: 403, body: { error: 'upgrade_unavailable' } });
    assert.deepEqual(await post('/api/instances/alpha/service/upgrade', { all: true }), { status: 403, body: { error: 'upgrade_unavailable' } });
    assert.equal((await post('/api/instances/alpha/service/restart')).status, 200);
    assert.deepEqual(jobs.asked, [['restart', 'alpha']]);
  }, { apiKey: 'k'.repeat(24), service: fakeService({ apps: () => [], jobs }) });
});

test('start, stop, restart and upgrade need an API key and a console that runs jobs, and one runs at a time', async () => {
  const key = 'k'.repeat(24);
  const jobs = fakeJobs();
  const service = fakeService({ apps: () => [], jobs });
  await withConsole(async ({ get, post }) => {
    assert.equal((await get('/api/instances/alpha/service')).status, 401);
    assert.equal((await get('/api/instances/alpha/service', { authorization: `Bearer ${key}` })).body.writable, true);
    const started = await post('/api/instances/alpha/service/restart');
    assert.equal(started.status, 200);
    assert.deepEqual(started.body.job, { id: 'job-1', action: 'restart', all: false, status: 'running', phase: null, createdAt: NOW, finishedAt: null, error: null, result: null });
    jobs.records[0].status = 'succeeded';
    await post('/api/instances/alpha/service/stop');
    jobs.records[1].status = 'succeeded';
    await post('/api/instances/alpha/service/start');
    jobs.records[2].status = 'succeeded';
    assert.equal((await post('/api/instances/alpha/service/upgrade')).body.job.phase, 'publishing');
    jobs.records[3].status = 'succeeded';
    assert.equal((await post('/api/instances/alpha/service/upgrade', { all: true })).body.job.all, true);
    // `all` is an upgrade's: a restart or stop is for the instance in the path alone.
    jobs.records[4].status = 'succeeded';
    await post('/api/instances/alpha/service/stop', { all: true });
    assert.deepEqual(jobs.asked, [['restart', 'alpha'], ['stop', 'alpha'], ['start', 'alpha'], ['upgrade', 'alpha'], ['upgrade', 'all'], ['stop', 'alpha']]);

    jobs.refuse = 'busy';
    assert.deepEqual(await post('/api/instances/alpha/service/restart'), { status: 409, body: { error: 'busy' } });
    jobs.refuse = 'restarting';
    assert.deepEqual(await post('/api/instances/alpha/service/restart'), { status: 503, body: { error: 'console_restarting' } });
    jobs.refuse = null;
    assert.deepEqual(await post('/api/instances/beta/service/restart'), { status: 404, body: { error: 'instance_not_found' } });
    assert.equal((await post('/api/instances/alpha/service/delete')).status, 404);
    assert.equal((await post('/api/instances/alpha/service/restart', '[]')).status, 400);
    assert.equal((await post('/api/instances/alpha/service/restart', {}, { 'content-type': 'application/json' })).status, 401);
    assert.equal(jobs.asked.length, 6);
  }, { apiKey: key, service });

  // Without a key the page reads the process and its log, and changes nothing.
  const closed = fakeJobs();
  await withConsole(async ({ get, post }) => {
    const { body } = await get('/api/instances/alpha/service');
    assert.equal(body.writable, false);
    assert.equal(body.controllable, true);
    assert.deepEqual(await post('/api/instances/alpha/service/stop'), { status: 403, body: { error: 'api_key_required' } });
    assert.deepEqual(closed.asked, []);
  }, { service: fakeService({ apps: () => [], jobs: closed }) });

  // A console that was started without the job runner.
  await withConsole(async ({ get, post }) => {
    assert.equal((await get('/api/instances/alpha/service', { authorization: `Bearer ${key}` })).body.controllable, false);
    assert.deepEqual(await post('/api/instances/alpha/service/restart'), { status: 503, body: { error: 'control_unavailable' } });
  }, { apiKey: key, service: fakeService({ apps: () => [] }) });
});

test('console reads the end of an instance\'s log, then only what was written since', async () => {
  const { createConsoleClient } = await import('../console/client.js');
  let outLog;
  const service = fakeService({ apps: (base) => {
    outLog = path.join(base, 'somewhere', 'alpha-out.log');
    return [{ name: 'superagent-alpha', pm2_env: { status: 'online', pm_out_log_path: outLog, pm_err_log_path: path.join(base, 'somewhere', 'alpha-error.log') } }];
  } });
  await withConsole(async ({ get, server }) => {
    // No file yet: the instance never wrote one.
    assert.deepEqual((await get('/api/instances/alpha/logs')).body, { stream: 'out', missing: true, continues: false, earlier: false, next: 0, lines: [] });
    fs.mkdirSync(path.dirname(outLog), { recursive: true });
    const record = (message, fields = {}) => `${JSON.stringify({ time: new Date(NOW).toISOString(), level: 'info', message, ...fields })}\n`;
    fs.writeFileSync(outLog, `${record('daemon_ready', { port: 3738 })}\u001b[31mplain text from a tool\u001b[0m ARK_API_KEY=sk-abcdefghijklmnop\n\n${record('half').slice(0, 20)}`);
    const first = (await get('/api/instances/alpha/logs?stream=out')).body;
    assert.deepEqual(first.lines, [
      { at: NOW, level: 'info', text: 'daemon_ready', detail: '{"port":3738}' },
      { at: null, level: null, text: 'plain text from a tool ARK_API_KEY=[REDACTED]', detail: '' },
    ]);
    assert.equal(first.earlier, false);
    assert.equal(first.continues, false);
    // The line still being written comes whole with the read after it.
    assert.equal(first.next, fs.statSync(outLog).size - 20);
    fs.appendFileSync(outLog, `${record('half').slice(20)}${record('turn_started', { runtime: 'codex' })}`);
    const second = (await get(`/api/instances/alpha/logs?after=${first.next}`)).body;
    assert.equal(second.continues, true);
    assert.deepEqual(second.lines.map((line) => line.text), ['half', 'turn_started']);
    assert.deepEqual((await get(`/api/instances/alpha/logs?after=${second.next}`)).body.lines, []);

    const longValue = 'x'.repeat(4500);
    fs.writeFileSync(outLog, [JSON.stringify([{ value: longValue }]), `[WARN] value=${longValue}`, ''].join('\n'));
    const [array, plain] = (await get('/api/instances/alpha/logs')).body.lines;
    assert.equal(array.jsonArray, true);
    assert.ok(array.text.endsWith('…'));
    assert.ok(plain.text.endsWith('…'));
    assert.ok(!plain.jsonArray);

    // A long file: its end only, from a whole line on, at most 400 lines.
    fs.writeFileSync(outLog, Array.from({ length: 6000 }, (_, index) => record(`记录 ${index}`)).join(''));
    const tail = (await get('/api/instances/alpha/logs')).body;
    assert.equal(tail.lines.length, 400);
    assert.equal(tail.lines.at(-1).text, '记录 5999');
    assert.equal(tail.earlier, true);
    const older = (await get(`/api/instances/alpha/logs?before=${tail.previous}`)).body;
    assert.equal(older.lines.length, 400);
    assert.equal(older.lines[0].text, '记录 5200');
    assert.equal(older.lines.at(-1).text, '记录 5599');
    assert.equal(older.next, tail.previous);
    assert(older.previous < tail.previous);
    assert.equal((await get(`/api/instances/alpha/logs?before=${tail.previous}&after=5`)).status, 400);
    fs.appendFileSync(outLog, Array.from({ length: 450 }, (_, index) => record(`新增 ${index}`)).join(''));
    const following = (await get(`/api/instances/alpha/logs?after=${tail.next}`)).body;
    assert.equal(following.continues, true);
    assert.equal(following.lines.length, 400);
    assert.equal(following.lines[0].text, '新增 0');
    assert.equal(following.lines.at(-1).text, '新增 399');
    const remainder = (await get(`/api/instances/alpha/logs?after=${following.next}`)).body;
    assert.deepEqual(remainder.lines.map((line) => line.text), Array.from({ length: 50 }, (_, index) => `新增 ${400 + index}`));

    // Rotated or emptied since: the page gets the end again, and is told so.
    fs.writeFileSync(outLog, record('after rotation'));
    const rotated = (await get(`/api/instances/alpha/logs?after=${tail.next}`)).body;
    assert.equal(rotated.continues, false);
    assert.deepEqual(rotated.lines.map((line) => line.text), ['after rotation']);

    assert.equal((await get('/api/instances/alpha/logs?stream=err')).body.missing, true);
    assert.equal((await get('/api/instances/alpha/logs?stream=all')).status, 400);
    assert.equal((await get('/api/instances/alpha/logs?after=-1')).status, 400);

    const alpha = createConsoleClient({ baseUrl: server.url.replace(/\/$/, '') }).instance('alpha');
    assert.equal((await alpha.logs()).lines[0].text, 'after rotation');
    assert.equal((await alpha.logs({ stream: 'err' })).stream, 'err');
    assert.equal((await alpha.service.read()).process.state, 'online');
    await assert.rejects(alpha.service.restart(), { status: 403, code: 'api_key_required' });
    await assert.rejects(alpha.service.upgrade({ all: true }), { status: 403, code: 'api_key_required' });
  }, { service });

  // An app pm2 no longer lists still has the files it last wrote, under pm2's own names.
  await withConsole(async ({ get, root }) => {
    fs.writeFileSync(path.join(root, '.ov-superagent', 'pm2', 'logs', 'superagent-alpha-error.log'), 'Error: boom\n    at main (main.mjs:1:1)\n');
    assert.deepEqual((await get('/api/instances/alpha/logs?stream=err')).body.lines.map((line) => line.text), ['Error: boom', '    at main (main.mjs:1:1)']);
  }, { service: fakeService({ apps: () => [] }) });
});

test('a machine without a manifest has no instances, and the console says so instead of failing', async () => {
  await withConsole(async ({ get, manifest }) => {
    fs.rmSync(manifest);
    assert.deepEqual(await get('/api/instances').then(({ status, body }) => [status, body]), [200, { instances: [] }]);
  });
});

test('the memory page: mirrored and archived lines, the archives in OpenViking, the soul, and what each line got attached', async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url);
    asked.push(`${pathname}${searchParams.get('uri') ? ` ${searchParams.get('uri')}` : ''}`);
    const json = (status, result) => new Response(JSON.stringify({ status: status === 200 ? 'ok' : 'error', result }), { status });
    if (pathname === '/api/v1/fs/ls') {
      return searchParams.get('uri') === 'viking://~/resources/emails'
        ? json(200, [{ uri: 'a', isDir: true, modTime: '2026-12-01T00:00:00.000Z' }, { uri: 'b', isDir: true, modTime: '2026-12-02T00:00:00.000Z' },
          { uri: '.abstract.md', isDir: false, modTime: '2026-12-03T00:00:00.000Z' }])
        : json(404, null);
    }
    return json(200, {});
  };
  await withConsole(async ({ get, dataDir }) => {
    fs.writeFileSync(path.join(path.dirname(dataDir), 'ov.json'), JSON.stringify({ url: 'http://ov.test', api_key: 'k' }));
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    // Epoch 2 (seq 1) was archived whole by an older daemon; epoch 3 (seqs 2-6, and a control row that is never synced)
    // is synced through 4 and archived through 3.
    db.exec(`CREATE TABLE ov_session_sync (epoch INTEGER PRIMARY KEY, session_id TEXT NOT NULL, uri TEXT, synced_seq INTEGER NOT NULL DEFAULT 0,
      pending_seq INTEGER, finalized_seq INTEGER NOT NULL DEFAULT -1, archived_seq INTEGER NOT NULL DEFAULT 0, archived_at_ms INTEGER)`);
    db.prepare('INSERT INTO ov_session_sync(epoch, session_id, synced_seq, finalized_seq, archived_seq, archived_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run(2, 's1', 1, 1, 0, null);
    db.prepare('INSERT INTO ov_session_sync(epoch, session_id, synced_seq, finalized_seq, archived_seq, archived_at_ms) VALUES (?, ?, ?, ?, ?, ?)').run(3, 's2', 4, -1, 3, NOW - 1000);
    db.prepare("INSERT INTO cognition_journal(epoch, kind, at_ms) VALUES (3, 'control', ?)").run(NOW);
    const activity = db.prepare("INSERT INTO activities(kind, title, inbound_seq, detail_json, occurred_at_ms) VALUES ('memory.attached', '附上记忆', ?, ?, ?)");
    const input = db.prepare("INSERT INTO activities(kind, title, inbound_seq, detail_json, occurred_at_ms) VALUES ('agent.steered', 'input', ?, ?, ?)");
    input.run(8, JSON.stringify({input:'[daemon preferences msg=om_8: standing preferences for this line]\n<memory who="owner" type="preferences">\nprivate text\n</memory>'}), NOW - 2400);
    const longText = 'a'.repeat(13000) + 'sender preference';
    const longInput = '[daemon preferences msg=om_9: standing preferences for this line]\n<memory who="sender" type="preferences">\n' + longText + '\n</memory>';
    const longId = input.run(9, JSON.stringify({ input: longInput }), NOW - 2300).lastInsertRowid;
    input.run(9, JSON.stringify({input:'discussion about [daemon recall and preferences]'}), NOW - 2300);
    input.run(10, JSON.stringify({input:'[daemon recall event=in10: OpenViking memory that may bear on this line]\n<memory type="facts" uri="viking://~/memory/test.md" />'}), NOW - 2200);
    input.run(11, JSON.stringify({input:'[daemon preferences message_id=om_11: standing preferences for this line]\n<memory who="sender" type="preferences">\nARK_API_KEY=sk-abcdefghijklmnop\npartial line…'}), NOW - 2100);
    activity.run(11, '{}', NOW - 6000);
    activity.run(7, JSON.stringify({ from: 'Ada', ownerFiles: 3, senderFiles: 1, search: 'hits',
      hits: [{ uri: 'viking://user/a/memories/experiences/ci.md', category: 'experiences', score: 0.82 }] }), NOW - 5000);
    activity.run(8, JSON.stringify({ from: 'Ada', ownerFiles: 3, senderFiles: 0, search: 'timeout', hits: [] }), NOW - 2500);
    db.exec("UPDATE connector_events SET chat_id = 'oc_1', chat_type = 'group' WHERE seq IN (7, 8)");
    const rows = db.prepare('SELECT epoch, COUNT(*) AS n FROM cognition_journal GROUP BY epoch').all();
    db.close();
    assert.deepEqual(rows.map((row) => [row.epoch, row.n]), [[2, 1], [3, 6]], 'the seed this test counts on');

    const { body: ov } = await get('/api/instances/alpha/openviking');
    assert.equal(ov.state, 'ok');
    assert.equal(ov.inputMemory.matched, 4);
    const owner = ov.inputMemory.records.find(({ seq }) => seq === 8);
    assert.equal(owner.preferences, true);
    assert.equal(owner.recall, false);
    assert.deepEqual(owner.preview, { title: null, text: 'private text', who: 'owner' });
    const memory = (id) => get('/api/instances/alpha/openviking/input-memory?activity=' + id);
    const trace = (await get('/api/instances/alpha/activity?input=' + longId)).body;
    assert.equal(trace.activities.find(row => row.id === longId).detail.input, longInput);
    assert.deepEqual((await memory(longId)).body.excerpts,
      [{ kind: 'preferences', who: 'sender', uri: null, text: longText, clipped: false }]);
    assert.deepEqual((await memory(owner.id)).body.excerpts,
      [{ kind: 'preferences', who: 'owner', uri: null, text: 'private text', clipped: false }]);
    const recall = ov.inputMemory.records.find(({ seq }) => seq === 10);
    assert.deepEqual((await memory(recall.id)).body.excerpts,
      [{ kind: 'recall', who: null, uri: 'viking://~/memory/test.md', text: '', clipped: false }]);
    const sender = ov.inputMemory.records.find(({ seq }) => seq === 11);
    assert.equal(sender.preview.text, 'ARK_API_KEY=[REDACTED] partial line…');
    assert.deepEqual((await memory(sender.id)).body.excerpts,
      [{ kind: 'preferences', who: 'sender', uri: null, text: 'ARK_API_KEY=[REDACTED]\npartial line…', clipped: true }]);
    assert.equal((await memory('999999999')).status, 404);
    assert.equal((await memory('bad')).status, 400);
    assert.deepEqual(ov.sync, { synced: 4, archived: 3, archivedAt: NOW - 1000, pending: 2, skipped: 0 });
    assert.deepEqual(ov.stored, { mail: { count: 2, lastAt: Date.parse('2026-12-02T00:00:00.000Z') }, meetings: { count: 0, lastAt: null } });
    assert.deepEqual(ov.soul, { kind: 'default', uri: null, readable: true });
    // Newest first, with the chat each line came from.
    assert.equal(ov.attached.find(({ seq }) => seq === 11).search, 'unknown');
    assert.deepEqual(ov.attached.filter(({ seq }) => seq !== 11).map(({ id, at, ...row }) => row), [
      { seq: 8, from: 'Ada', source: 'lark', chatType: 'group', chatName: '产品讨论', ownerFiles: 3, senderFiles: 0, search: 'timeout', hits: [] },
      { seq: 7, from: 'Ada', source: 'lark', chatType: 'group', chatName: '产品讨论', ownerFiles: 3, senderFiles: 1, search: 'hits',
        hits: [{ uri: 'viking://user/a/memories/experiences/ci.md', category: 'experiences', score: 0.82 }] },
    ]);
    assert.ok(asked.includes('/api/v1/fs/ls viking://~/resources/meetings'));
  }, { fetchImpl });
});

test('only authentication and access errors mark a reachable OpenViking as unauthorized', async () => {
  let status;
  const fetchImpl = async (url) => new URL(url).pathname === '/api/v1/system/status'
    ? Response.json({status:'error'}, {status})
    : Response.json({status:'ok', result:[]});
  await withConsole(async ({ get, dataDir }) => {
    fs.writeFileSync(path.join(path.dirname(dataDir), 'ov.json'), JSON.stringify({url:'http://ov.test'}));
    for (const [code, expected] of [[401,'unauthorized'], [403,'unauthorized'], [404,'error'], [422,'error']]) {
      status = code;
      assert.equal((await get('/api/instances/alpha/openviking')).body.state, expected);
    }
  }, { fetchImpl });
});

test('memory previews read scoped archive files and the instance soul', async () => {
  const meetings = 'viking://~/resources/meetings';
  const uri = meetings + '/123/note.md';
  const ovReads = [];
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url);
    const target = searchParams.get('uri');
    const result = (body, status = 200) => Response.json({ status: status === 200 ? 'ok' : 'error', result: body }, { status });
    if (pathname === '/api/v1/fs/ls') {
      if (target !== meetings) return result(null, 404);
      return result([
        { uri: meetings + '/123', isDir: true, modTime: '2026-12-02T00:00:00Z' },
        { uri: meetings + '/not-a-meeting', isDir: true },
      ]);
    }
    ovReads.push(target);
    if (target === uri) return result(searchParams.get('limit') === '1' ? '# Release review' : '# Release review\n' + 'x'.repeat(13000));
    if (target === 'viking://~/SOUL.md') return result(null, 404);
    if (target === 'viking://~/memories/soul.md') return result('# Legacy persona');
    return result(null, 503);
  };
  await withConsole(async ({ get, manifest, root }) => {
    const base = '/api/instances/alpha/openviking';
    fs.writeFileSync(path.join(root, 'ov.json'), JSON.stringify({ url: 'http://ov.test', api_key: 'k' }));
    assert.deepEqual((await get(base + '/archives/mail')).body, { state: 'ok', entries: [] });
    assert.deepEqual((await get(base + '/archives/meetings')).body, {
      state: 'ok', entries: [{ id: '123', at: Date.parse('2026-12-02T00:00:00Z'), title: 'Release review' }],
    });
    assert.equal((await get(base + '/archives/meetings?id=123%2Ftranscript.md')).status, 404);
    assert.equal((await get(base + '/archives/meetings?id=123%2F..%2F..%2FSOUL.md')).status, 404);
    assert.deepEqual(ovReads, [uri], 'invalid entries cannot redirect an OpenViking read');
    const note = (await get(base + '/archives/meetings?id=123')).body;
    assert.equal(note.uri, uri);
    assert.equal(note.truncated, true);
    assert.ok(note.text.startsWith('# Release review\n'));

    assert.deepEqual((await get(base + '/soul')).body, {
      state: 'ok', uri: 'viking://~/memories/soul.md', text: '# Legacy persona', truncated: false,
    });
    const soulFile = path.join(root, 'local-soul.md');
    fs.writeFileSync(soulFile, '# Local persona');
    const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    config.agents[0].soulUri = soulFile;
    fs.writeFileSync(manifest, JSON.stringify(config));
    assert.deepEqual((await get(base + '/soul?uri=ignored')).body, {
      state: 'ok', uri: null, text: '# Local persona', truncated: false,
    });
  }, { fetchImpl });
});

test('the soul card and preview use the same legacy sources as the runtime', async () => {
  let defaultText = ' \n\t';
  const reads = [];
  const fetchImpl = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/api/v1/content/read') {
      const uri = searchParams.get('uri');
      const limit = Number(searchParams.get('limit'));
      reads.push(uri);
      const text = uri === OV_SOUL_URI ? defaultText : '# Legacy persona';
      return Response.json({ status: 'ok', result: limit === -1 ? text : text.split('\n').slice(0, limit).join('\n') });
    }
    return Response.json({ status: 'ok', result: [] });
  };
  await withConsole(async ({ get, manifest, root }) => {
    const base = '/api/instances/alpha/openviking';
    fs.writeFileSync(path.join(root, 'ov.json'), JSON.stringify({ url: 'http://ov.test', api_key: 'k' }));
    assert.deepEqual((await get(base + '/soul')).body, {
      state: 'ok', uri: LEGACY_OV_SOUL_URI, text: '# Legacy persona', truncated: false,
    });
    assert.deepEqual(reads.splice(0), [OV_SOUL_URI, LEGACY_OV_SOUL_URI]);

    defaultText = '\n'.repeat(130) + '# Default persona';
    const defaultPreview = (await get(base + '/soul')).body;
    assert.equal(defaultPreview.uri, OV_SOUL_URI);
    assert.equal(defaultPreview.truncated, true);
    assert.deepEqual(reads.splice(0), [OV_SOUL_URI]);

    const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    config.agents[0].soulUri = path.join(DEFAULT_PROMPT_DIR, 'roles', 'colleague.md');
    fs.writeFileSync(manifest, JSON.stringify(config));
    const overview = (await get(base)).body;
    assert.deepEqual(overview.soul, {
      kind: 'file', uri: path.join(DEFAULT_PROMPT_DIR, 'SOUL.md'), readable: true,
    });
    const localPreview = (await get(base + '/soul')).body;
    assert.equal(localPreview.state, 'ok');
    assert.match(localPreview.text, /AI counterpart/);
    assert.deepEqual(reads, []);
  }, { fetchImpl });
});

test('runtime flags require authorization, omit settings and work without a second database read', async () => {
  const apiKey = 'console-test-key';
  const headers = { authorization: 'Bearer ' + apiKey };
  await withConsole(async ({ get, manifest, root }) => {
    const route = '/api/instances/alpha/runtime';
    const deployment = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    deployment.env.AGY_BIN = path.join(root, 'pinned-agy');
    fs.writeFileSync(deployment.env.AGY_BIN, '', { mode: 0o700 });
    fs.writeFileSync(manifest, JSON.stringify(deployment));
    assert.equal((await get(route + '?flags=1')).status, 401);
    assert.equal((await get('/api/instances/absent/runtime?flags=1', headers)).status, 404);
    const full = (await get(route, headers)).body;
    assert.ok(full.basics && full.runtimes.length > 1);
    assert.equal(full.runtimes.find(item => item.id === 'agy').available, true);
    const flags = { runtimes: full.runtimes.map(({ id, available }) => ({ id, available })) };
    assert.deepEqual((await get(route + '?flags=1', headers)).body, flags);
    assert.deepEqual((await get(route + '?defer=1&flags=1', headers)).body, flags);
    const deferred = (await get(route + '?defer=1', headers)).body;
    if (process.platform === 'win32') {
      assert.ok(deferred.availabilityPending && deferred.runtimes.every(item => item.available === null));
    } else {
      assert.deepEqual(deferred, full);
    }
    deployment.agents[0].dataDir = path.join(root, 'no-db');
    fs.mkdirSync(deployment.agents[0].dataDir);
    fs.writeFileSync(manifest, JSON.stringify(deployment));
    assert.deepEqual((await get(route + '?flags=1', headers)).body, flags);
    fs.unlinkSync(deployment.env.AGY_BIN);
    const afterRemoval = (await get(route + '?flags=1', headers)).body;
    assert.equal(afterRemoval.runtimes.find(item => item.id === 'agy').available, false);
    assert.equal((await get(route, headers)).status, 503);
  }, { apiKey });
});

test('authenticated console saves a persona in the live daemon and rejects stale revisions', async () => {
  const apiKey = 'console-test-key';
  const route = '/api/instances/alpha/governance';
  await withConsole(async ({ get, post, manifest, dataDir }) => {
    const logger = { info() {}, warn() {}, error() {} };
    const config = { dataDir, manifestPath: manifest, host: '127.0.0.1', port: 0, instanceId: 'alpha',
      agentName: 'Alpha', soulUri: OV_SOUL_URI, soulText: 'Old', workerSlots: 3, workerReservedSlots: 1 };
    const listenFile = new ListenFile({ file: path.join(dataDir, 'listen.json') });
    let document = config.soulText;
    let reads = 0;
    const governance = new Governance({
      config, listenFile, logger, actions: { routerToolBudget: { limit: 6 },
        ovClient: { read: async () => { reads++; return document; } },
        ovToolClient: () => ({ async write({ content, uri }) { assert.equal(uri, OV_SOUL_URI); document = content; } }),
      },
      async reloadSoulWhenIdle() { await governance.load(config); },
    });
    const daemon = await startHttpApi({
      config, logger, store: {},
      consoleRouter: createConsoleRouter({ config, logger, governance, ready: () => true }),
    });
    try {
      const deployment = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const { port } = daemon.address();
      deployment.agents[0].port = port;
      fs.writeFileSync(manifest, JSON.stringify(deployment));
      governance.start();
      assert.equal((await fetch(`http://127.0.0.1:${port}${CONSOLE_GOVERNANCE_PATH}`)).status, 403);
      assert.equal((await get(route)).status, 401);
      const headers = { authorization: `Bearer ${apiKey}` };
      const { body: initial } = await get(route, headers);
      assert.equal(initial.sections.permissions, undefined);
      const statusRoute = route + '?view=status';
      assert.equal((await get(statusRoute)).status, 401);
      const before = reads;
      for (let i = 0; i < 6; i++) {
        const { body: state } = await get(statusRoute, headers);
        assert.deepEqual(state, { revision: initial.revision, sections: initial.sections,
          status: initial.status, applied: initial.applied });
      }
      assert.equal(reads, before);
      const change = { ...initial, action: 'persona', expected: initial.revision, role: 'Review changes', mode: 'form' };
      assert.equal((await post(route, change)).status, 200);
      await governance.pending;
      const { body: saved } = await get(route, headers);
      assert.equal(saved.status, 'applied');
      assert.equal(saved.soulMarkdown, config.soulText);
      assert.match(config.soulText, /Review changes/);
      assert.equal(saved.permissionsEnabled, undefined);
      assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).agents[0].soulUri, undefined);
      assert.equal((await post(route, change)).status, 409);
    } finally {
      await new Promise(resolve => daemon.close(resolve));
    }
  }, { apiKey });
  await withConsole(async ({ get, post }) => {
    assert.equal((await get(route)).status, 403);
    assert.equal((await post(route)).status, 403);
  });
});

test('console router controls use the instance daemon, reject stale edits, and gate writes', async () => {
  const apiKey = 'console-test-key';
  await withConsole(async ({ get, post, manifest, dataDir }) => {
    const logger = { warn() {}, error() {} };
    let revision = 0;
    let model = 'example-v1';
    const runtime = {
      async snapshot() {
        return { runtime: 'codex', model, effort: '', revision,
          models: [{ id: 'example-v1', efforts: [] }, { id: 'example-v2', efforts: [] }, { id: 'example-broken', efforts: [] }] };
      },
      async transition(request) {
        assert.equal(request.kind, 'select-model');
        assert.equal(request.expectedRevision, revision);
        if (request.selector === 'example-broken') {
          revision += 2;
          throw new Error('example-broken exited before switch commit');
        }
        model = request.selector;
        revision++;
        return { ok: true, model };
      },
    };
    const config = { dataDir, host: '127.0.0.1', port: 0, scheduler: 'workers' };
    const recorded = [];
    let installed = true;
    let runtimes;
    const agentInformation = { runtime: 'codex', model, usage: [] };
    const daemon = await startHttpApi({
      config, logger, store: {}, agentInformation: () => agentInformation,
      consoleRouter: createConsoleRouter({
        config, runtime, logger, ready: () => true,
        available: ({ refresh } = {}) => {
          if (refresh || !runtimes) runtimes = { codex: { available: true }, pi: { available: installed } };
          return runtimes;
        },
        record: (command, ok) => recorded.push([command, ok]),
      }),
    });
    try {
      const { port } = daemon.address();
      const manifestValue = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      manifestValue.agents[0].port = port;
      fs.writeFileSync(manifest, JSON.stringify(manifestValue));
      assert.equal((await fetch(`http://127.0.0.1:${port}${CONSOLE_ROUTER_PATH}`)).status, 403);
      const usageUrl = `http://127.0.0.1:${port}/api/usage`;
      const usage = await fetch(usageUrl);
      assert.equal(usage.status, 200);
      assert.deepEqual(await usage.json(), agentInformation);
      assert.equal((await fetch(usageUrl, { method: 'POST' })).status, 405);
      const base = '/api/instances/alpha/router';
      assert.equal((await post(base, {}, { 'content-type': 'application/json' })).status, 401);
      const headers = { authorization: `Bearer ${apiKey}` };
      const { body: { live } } = await get(base, headers);
      assert.deepEqual(live.runtimes, ['codex', 'pi']);
      assert.deepEqual(live.models, ['example-v1', 'example-v2', 'example-broken']);
      const edit = { revision: live.revision, generation: live.generation };
      assert.equal((await post(base, { command: 'new', value: 'x', ...edit })).status, 400);
      assert.equal((await post(base, { command: 'runtime', value: 'claude', ...edit })).status, 400);
      installed = false;
      const change = { command: 'model', value: 'example-v2', ...edit };
      const applied = (await post(base, change)).body;
      assert.equal(applied.ok, true);
      assert.equal(applied.code, 'applied');
      assert.equal(applied.settings.model, 'example-v2');
      assert.deepEqual(applied.settings.runtimes, live.runtimes);
      assert.deepEqual((await get(base, headers)).body.live.runtimes, ['codex']);
      assert.equal((await post(base, change)).status, 409);
      const refused = (await post(base, { ...change, value: 'not-in-catalog', revision: applied.settings.revision })).body;
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'model_unknown');
      // A failed change moves the revision too; it says why, and is not `stale`.
      const broken = (await post(base, { ...change, value: 'example-broken', revision: refused.settings.revision })).body;
      assert.equal(broken.ok, false);
      assert.equal(broken.code, 'apply_failed');
      assert.equal(broken.details.reason, 'example-broken exited before switch commit');
      assert.deepEqual(recorded, [['model', true], ['model', false], ['model', false]]);
    } finally {
      await new Promise((resolve) => daemon.close(resolve));
    }
  }, { apiKey });

  await withConsole(async ({ get, post }) => {
    const base = '/api/instances/alpha/router';
    assert.equal((await get(base)).body.live, null);
    assert.equal((await post(base, {})).status, 403);
    assert.equal((await post(base + '/scheduler', {})).status, 403);
  });
});

test('scheduler edits reserve the restart job and compare the latest manifest setting', async () => {
  let busy = true;
  const jobs = {
    start(action, id, { beforeStart }) {
      assert.equal(action, 'restart');
      assert.equal(id, 'alpha');
      if (busy) return { refused: 'busy' };
      beforeStart();
      return { job: { id: 'test', target: id, action, status: 'running', createdAt: new Date().toISOString() } };
    },
  };
  await withConsole(async ({ post, manifest }) => {
    const route = '/api/instances/alpha/router/scheduler';
    const change = { scheduler: 'inbox', expected: 'workers' };
    const read = () => JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const initial = read();
    initial.agents[0].id = ' alpha ';
    fs.writeFileSync(manifest, JSON.stringify(initial));
    assert.equal((await post(route, change)).body.error, 'busy');
    assert.deepEqual(read(), initial);
    busy = false;
    assert.equal((await post(route, { ...change, scheduler: 'unknown' })).status, 400);
    assert.equal((await post(route, change)).body.job.status, 'running');
    assert.deepEqual(read(), { ...initial, agents: [{ ...initial.agents[0], scheduler: 'inbox' }] });
    assert.equal((await post(route, { ...change, scheduler: 'legacy' })).body.error, 'router_settings_changed');
    assert.equal(read().agents[0].scheduler, 'inbox');
  }, { jobs, apiKey: 'console-test-key' });
});

async function withWorkerConsole(callback, { routerRuntime = 'codex', jobs, live = [], onWorkerChange, record } = {}) {
  const apiKey = crypto.randomUUID();
  const headers = { authorization: 'Bearer ' + apiKey };
  const base = '/api/instances/alpha';
  await withConsole(async ({ get, post, manifest, root, server, dataDir }) => {
    const config = { dataDir, instanceId: 'alpha', manifestPath: manifest, host: '127.0.0.1', port: 0,
      scheduler: 'workers', workerSlots: 3, workerReservedSlots: 1, workerProfiles: [], taskWorkerChoice: true };
    const logger = { info() {}, warn() {}, error() {} };
    const snapshot = { runtime: routerRuntime, model: 'gpt-6-astra', effort: 'high', models: [], revision: 1 };
    const meta = new Map();
    const workerSettings = new WorkerSettings({ config, router: () => snapshot, store: {
      getSetting: (key) => meta.get(key), setSetting: (key, value) => meta.set(key, value),
    } });
    const tasks = { pump() {}, overview: () => ({ live }) };
    const daemon = await startHttpApi({ config, logger, store: {}, consoleRouter: createConsoleRouter({
      config, tasks, workerSettings, onWorkerChange, record, logger, ready: () => true, runtime: { snapshot: async () => snapshot },
      available: () => ({ codex: { available: true } }),
    }) });
    try {
      const value = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      value.agents[0].port = daemon.address().port;
      fs.writeFileSync(manifest, JSON.stringify(value));
      // Exercise a real, non-empty catalog that omits the Router's custom model.
      fs.writeFileSync(path.join(dataDir, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'listed' }] }));
      const previousHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = dataDir;
      try {
        await callback({ config, server, apiKey, workerSettings, get, root,
          read: async (path) => (await get(base + path, headers)).body,
          save: (path, body) => post(base + path, body) });
      } finally {
        if (previousHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = previousHome;
      }
    } finally { await new Promise((resolve) => daemon.close(resolve)); }
  }, { apiKey, jobs, fetchImpl: async (url, init) => String(url).endsWith('/health')
    ? Response.json({ status: 'ok', activeTurns: 0, connectors: {}, runtimes: { codex: { available: true } } })
    : globalThis.fetch(url, init) });
}

test('worker editor shares card settings and updates live profiles across the authenticated HTTP boundary', async () => {
  let profileChecks = 0;
  const recorded = [];
  await withWorkerConsole(async ({ config, read, save, workerSettings }) => {
    const state = await read('/worker');
    const changes = { expected: state.revision, runtime: '', model: '', effort: 'medium', slots: 4,
      reservedSlots: 0, fallback: 'off', taskChoice: 'off' };
    assert.equal((await save('/worker', { ...changes, slots: 0 })).status, 400);
    assert.equal((await save('/worker', { ...changes, model: state.router.model })).status, 400);
    assert.equal((await save('/worker', changes)).status, 200);
    assert.equal(profileChecks, 1);
    assert.equal(workerSettings.modelFor('codex').effort, 'medium');
    assert.deepEqual(workerSettings.slotOverrides(), { slots: 4, reservedSlots: 0 });
    assert.equal(workerSettings.taskChoice(), false);
    workerSettings.setEffort('codex', 'low');
    assert.equal((await save('/worker', changes)).status, 409);
    assert.equal((await read('/worker')).overrides.codex.effort, 'low');
    assert.equal(state.supportsSlotUpdate, true);
    const limits = { expected: (await read('/worker')).revision, slots: 16, reservedSlots: 5 };
    const saved = await save('/worker', limits);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, await read('/worker'));
    assert.equal(saved.body.overrides.codex.effort, 'low');
    assert.equal(saved.body.taskChoice, 'off');
    assert.equal(saved.body.fallback, 'off');
    assert.deepEqual(workerSettings.slotOverrides(), { slots: 16, reservedSlots: 5 });
    assert.equal((await save('/worker', limits)).status, 409);
    assert.equal(profileChecks, 1, 'saving only slots must not recheck every profile');
    assert.deepEqual(recorded, ['worker defaults', 'worker defaults']);
    const path = '/worker-profiles';
    const profile = { id: 'review', description: 'Review', runtime: 'codex', instructions: 'A'.repeat(4050) };
    const write = async (profiles) => save(path, { profiles, expected: (await read(path)).revision });
    const rawAgent = () => JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')).agents[0];
    assert.equal(Object.hasOwn(rawAgent(), 'workerProfiles'), false);
    assert.equal((await write([profile])).status, 200);
    assert.equal(config.workerProfiles[0].id, 'review');
    assert.equal(profileChecks, 2);
    assert.equal((await write([{ ...profile, enabled: false }])).status, 200);
    assert.equal(config.workerProfiles[0].enabled, false);
    assert.equal((await write([])).status, 200);
    assert.deepEqual(config.workerProfiles, []);
    assert.equal(Object.hasOwn(rawAgent(), 'workerProfiles'), false);
    assert.equal((await write([profile])).status, 200);
    assert.deepEqual(rawAgent().workerProfiles, [profile]);
  }, { onWorkerChange: () => { profileChecks++; }, record: command => recorded.push(command) });
});

test('the console requires a fixed runtime for new profiles, even when disabled', async () => {
  for (const routerRuntime of ['codex', 'copilot']) {
    await withWorkerConsole(async ({ config, read, save }) => {
      const route = '/worker-profiles';
      const { revision: expected } = await read(route);
      const profile = { id: 'review', description: 'Review', runtime: 'inherit' };
      for (const item of [profile, { ...profile, enabled: false }]) {
        const result = await save(route, { expected, profiles: [item] });
        assert.equal(result.status, 400);
        assert.equal(result.body.error, 'worker_runtime_required');
        assert.equal((await read(route)).revision, expected);
        assert.deepEqual(config.workerProfiles, []);
      }
      const fixed = { ...profile, runtime: 'codex' };
      assert.equal((await save(route, { expected, profiles: [fixed] })).status, 200);
      const revision = (await read(route)).revision;
      assert.equal((await save(route, { expected: revision, profiles: [profile] })).status, 400);
      assert.deepEqual((await read(route)).profiles, [fixed]);
    }, { routerRuntime });
  }
});

test('an incompatible inherited profile does not block unrelated edits or disabling', async () => {
  await withWorkerConsole(async ({ config, read, save, workerSettings }) => {
    const route = '/worker-profiles';
    const write = async (profiles) => (await save(route, { profiles, expected: (await read(route)).revision })).status;
    const inherited = { id: 'review', runtime: 'inherit', effort: 'high', description: 'Review' };
    const other = { id: 'build', runtime: 'codex', description: 'Build' };
    // Simulate a manifest persisted by an older version.
    const manifest = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8'));
    manifest.agents[0].workerProfiles = [inherited];
    fs.writeFileSync(config.manifestPath, JSON.stringify(manifest));
    assert.deepEqual((await read(route)).profiles, [inherited]);
    assert.equal(await write([inherited, { ...inherited, id: 'copy' }]), 400);
    workerSettings.setRuntime('agy');
    assert.equal(await write([inherited, other]), 200);
    assert.equal(await write([inherited, { ...other, description: 'Updated' }]), 200);
    assert.equal(await write([inherited]), 200);
    assert.equal(await write([{ ...inherited, effort: 'low' }]), 400);
    assert.equal(await write([{ ...inherited, enabled: false }]), 200);
    assert.equal(await write([inherited]), 400);
    assert.equal(await write([{ ...inherited, enabled: false, effort: 'bogus' }]), 400);
    const pinned = { ...inherited, runtime: 'codex' };
    assert.equal(await write([pinned]), 200);
    assert.deepEqual((await read(route)).profiles, [pinned]);
    assert.equal(config.workerProfiles[0].runtime, 'codex');
    assert.equal(await write([inherited]), 400);
    assert.equal(await write([]), 200);
  });
});

test('a busy manifest leaves the profile draft retryable without publishing a change', async () => {
  await withWorkerConsole(async ({ config, read, save }) => {
    const route = '/worker-profiles';
    const before = await read(route);
    const profiles = [{ id: 'review', description: 'Review', runtime: 'codex' }];
    const change = { expected: before.revision, profiles };
    const lock = new InstanceLock(config.manifestPath + '.lock');
    lock.acquire();
    try {
      const result = await save(route, change);
      assert.equal(result.status, 409);
      assert.equal(result.body.error, 'busy');
      assert.deepEqual(config.workerProfiles, []);
      assert.equal((await read(route)).revision, before.revision);
    } finally { lock.release(); }
    assert.equal((await save(route, change)).status, 200);
    assert.deepEqual((await read(route)).profiles, profiles);
  });
});

test('Worker profile replacement retries only transient denials and never publishes a failed edit', async t => {
  const route = '/worker-profiles';
  let publications = 0;
  await withWorkerConsole(async ({ config, read, save }) => {
    const file = config.manifestPath;
    const original = fs.readFileSync(file, 'utf8');
    const profiles = [{ id: 'review', description: 'Review', runtime: 'codex' }];
    const change = { expected: (await read(route)).revision, profiles };
    const rename = fs.renameSync;
    const copy = fs.copyFileSync;
    let attempts, backups, staged, fail;
    t.mock.method(fs, 'copyFileSync', (from, to, ...args) => {
      if (to === file + '.bak') backups++;
      return copy(from, to, ...args);
    });
    t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === file) {
        staged.add(from);
        attempts++;
        const code = fail(from, attempts);
        if (code) throw Object.assign(new Error('replace denied'), { code });
      }
      return rename(from, to);
    });
    async function attempt(inject, count, error, expectedFile = original) {
      attempts = backups = 0;
      staged = new Set();
      fail = inject;
      const result = await save(route, change);
      assert.equal(result.status, error ? 409 : 200);
      assert.equal(result.body.error, error);
      assert.equal(attempts, count);
      assert.equal(backups, 1);
      assert.equal(staged.size, 1);
      assert.equal(fs.existsSync([...staged][0]), false);
      assert.equal(fs.existsSync(file + '.lock'), false);
      assert.equal(fs.readFileSync(file + '.bak', 'utf8'), original);
      if (error) {
        assert.equal(publications, 0);
        assert.deepEqual(config.workerProfiles, []);
        assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, expectedFile);
      }
    }
    const failed = 'router_config_not_saved';
    await attempt(() => 'EACCES', 1, failed);
    await attempt(() => 'EBUSY', 1, failed);
    await attempt(() => 'EPERM', supportsFileReplaceRetry ? 4 : 1, failed);
    if (!supportsFileReplaceRetry) return;
    for (const mutate of [source => fs.appendFileSync(source, ' '), source => fs.unlinkSync(source)]) {
      await attempt((source, n) => {
        if (n === 2) mutate(source);
        return 'EPERM';
      }, 2, failed);
    }
    const external = JSON.parse(original);
    external.agents[0].displayName = 'Edited elsewhere';
    for (const content of [JSON.stringify(external), null]) {
      await attempt((source, n) => {
        if (n === 2) {
          if (content === null) fs.unlinkSync(file);
          else fs.writeFileSync(file, content);
        }
        return 'EPERM';
      }, 2, 'router_settings_changed', content);
      fs.writeFileSync(file, original);
    }
    await attempt((source, n) => n <= 2 && 'EPERM', 3);
    assert.equal(publications, 1);
    assert.deepEqual((await read(route)).profiles, profiles);
    assert.equal(config.workerProfiles[0].id, 'review');
    assert.equal((await save(route, change)).body.error, 'router_settings_changed');
    assert.equal(publications, 1);
    assert.equal(backups, 1);
  }, { onWorkerChange: () => { publications++; } });
});

test('a stale daemon cannot save profiles to a replacement instance with the same ID and revision', async () => {
  await withWorkerConsole(async ({ config, read }) => {
    const { revision: expected } = await read('/worker-profiles');
    const replacement = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8'));
    replacement.agents[0].dataDir = config.dataDir + '-replacement';
    fs.writeFileSync(config.manifestPath, JSON.stringify(replacement));
    const profiles = [{ id: 'review', description: 'Review', runtime: 'codex' }];
    const result = saveWorkerProfiles(config, {}, { expected, profiles }, 'codex');
    assert.equal(result.status, 409);
    assert.equal(result.body.error, 'router_settings_changed');
    assert.equal(fs.readFileSync(config.manifestPath, 'utf8'), JSON.stringify(replacement));
    assert.deepEqual(config.workerProfiles, []);
  });
});

test('console profiles are revision checked and published to the running worker without restarts', async () => {
  const route = '/worker-profiles';
  let busy = true;
  const jobs = { busy: () => busy, start: () => assert.fail('unexpected restart') };
  const live = [];
  let publications = 0;
  await withWorkerConsole(async ({ config, read: readSettings, save: post, get, root }) => {
    const manifest = config.manifestPath;
    const read = () => JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const initial = read();
    const settings = () => readSettings(route);
    const { revision: expected, runtimes, editable } = await settings();
    assert.ok(editable);
    assert.ok(runtimes.some((runtime) => runtime.id === 'claude' && runtime.models.includes('sonnet')));
    const profile = { id: 'data', description: 'Check metrics', runtime: 'codex', instructions: 'Explain rates.' };
    const create = { profiles: [profile], expected };
    assert.equal((await get('/api/instances/alpha' + route)).status, 401);
    const blocked = await post(route, create);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error, 'busy');
    assert.deepEqual(read(), initial);
    assert.deepEqual(config.workerProfiles, []);
    busy = false;
    for (const profiles of [[profile, profile], [{ ...profile, effort: 'unknown' }], [{ ...profile, tags: [] }]]) {
      assert.equal((await post(route, { expected, profiles })).body.error, 'invalid_worker_profiles');
    }
    const file = path.join(root, 'role.md');
    fs.writeFileSync(file, 'Text stays local');
    for (const patch of [{ instructions: undefined, instructionsFile: file }, { skills: ['~/example/SKILL.md'] }]) {
      assert.equal((await post(route, { expected, profiles: [{ ...profile, ...patch }] })).body.error, 'local_profile_path');
    }
    assert.equal((await post(route, { expected, profiles: [{ ...profile, skills: ['missing-skill-7654321'] }] })).body.error,
      'worker_profile_files');
    assert.deepEqual(read(), initial);
    assert.equal(publications, 0);
    const saved = await post(route, create);
    assert.equal(saved.status, 200);
    assert.equal(config.workerProfiles[0].instructions, profile.instructions);
    assert.deepEqual(read().agents[0].workerProfiles, [profile]);
    assert.equal(config.workerProfiles[0].id, 'data');
    live.push({ worker_profile: 'data' });
    assert.equal((await post(route, { expected: (await settings()).revision, profiles: [] })).body.error, 'worker_profile_in_use');
    live.pop();
    const created = await settings();
    assert.deepEqual(created.profiles, [profile]);
    assert.equal(created.revision, saved.body.revision);
    assert.notEqual(created.revision, expected);
    assert.equal((await post(route, { expected, profiles: [] })).body.error, 'router_settings_changed');
    assert.equal(publications, 1);
    assert.deepEqual(read().agents[0].workerProfiles, [profile]);
    assert.equal(config.workerProfiles[0].instructions, profile.instructions);
    const edited = { ...profile, runtime: 'claude', model: 'sonnet', effort: 'high' };
    assert.equal((await post(route, { expected: created.revision, profiles: [edited] })).status, 200);
    assert.deepEqual(read().agents[0].workerProfiles, [edited]);
    assert.equal(config.workerProfiles[0].model, edited.model);
    assert.equal((await post(route, { expected: (await settings()).revision, profiles: [] })).status, 200);
    assert.deepEqual(read(), initial);
    assert.deepEqual(config.workerProfiles, []);

    // Paths already trusted by the operator survive edits. No resolved text crosses the API.
    initial.agents[0].workerProfiles = [{ ...profile, instructions: undefined, instructionsFile: file }];
    fs.writeFileSync(manifest, JSON.stringify(initial));
    const existing = await settings();
    assert.ok(!JSON.stringify(existing).includes('Text stays local'));
    existing.profiles[0].description = 'Compare cohorts';
    assert.equal((await post(route, { expected: existing.revision, profiles: existing.profiles })).status, 200);
    assert.equal(read().agents[0].workerProfiles[0].instructionsFile, file);
    assert.equal(config.workerProfiles[0].instructions, 'Text stays local');
    assert.ok(!JSON.stringify(await settings()).includes('Text stays local'));
    const changed = read();
    changed.agents[0].scheduler = 'inbox';
    fs.writeFileSync(manifest, JSON.stringify(changed));
    assert.equal((await settings()).editable, false);
    assert.equal((await post(route, { expected: (await settings()).revision, profiles: [] })).status, 409);
    assert.deepEqual(read(), changed);
    assert.equal(publications, 4);
  }, { jobs, live, onWorkerChange: () => { publications++; } });
});

test('the worker skill catalog prefers .agents and exposes only selectable summaries', async () => {
  await withWorkerConsole(async ({ root, read }) => {
    const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
    const previous = process.env[key];
    process.env[key] = root;
    try {
      for (const source of ['.agents', '.codex']) {
        for (const name of ['review', 'bad name']) {
          const dir = path.join(root, source, 'skills', name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\r\ndescription: "From ' + source + '"\r\n---\r\nprivate body');
        }
      }
      assert.deepEqual(await read('/worker/skills'), {
        skills: [{ name: 'review', description: 'From .agents', source: '.agents' }],
      });
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
});

test('read-only console exposes profile summaries and selected task IDs without role text or paths', async () => {
  await withConsole(async ({ get, post, manifest, dataDir }) => {
    const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    const summary = { id: 'backend', runtime: 'claude', description: 'API work' };
    config.agents[0].workerProfiles = [{ ...summary, instructions: 'private', skills: ['~/private/SKILL.md'] }];
    fs.writeFileSync(manifest, JSON.stringify(config));
    const base = '/api/instances/alpha';
    const { body } = await get(base + '/worker-profiles');
    assert.deepEqual(body.profiles, [summary]);
    assert.equal(body.editable, false);
    assert.equal((await get(base + '/worker/skills')).status, 403);
    assert.equal((await get(base + '/worker')).status, 403);
    assert.equal((await post(base + '/worker-profiles', { profiles: [] })).status, 403);
    assert.equal((await get(base + '/tasks/t2')).body.workerProfile, null);
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec("ALTER TABLE tasks ADD COLUMN worker_profile TEXT; UPDATE tasks SET worker_profile = 'backend' WHERE id = 't2'");
    db.close();
    assert.equal((await get(base + '/tasks')).body.tasks.find((task) => task.id === 't2').workerProfile, 'backend');
    assert.equal((await get(base + '/tasks/t2')).body.workerProfile, 'backend');
  });
});

test('console surfaces resolved default models, default efforts, and worker inheritance from router', async () => {
  const apiKey = 'console-test-key';
  const health = () => ({
    status: 'ready',
    uptimeSeconds: 12,
    activeTurns: 0,
    connectors: { lark: { running: true } },
    router: {
      runtime: 'codex',
      model: null,
      resolvedModel: 'gpt-6.2-astra',
      effort: null,
      defaultEffort: 'medium',
    },
  });
  await withConsole(async ({ get, dataDir, manifest }) => {
    const dbFile = path.join(dataDir, 'superagent.sqlite3');
    const setMeta = (entries) => {
      const db = new DatabaseSync(dbFile);
      try {
        const del = db.prepare('DELETE FROM meta WHERE key = ?');
        const put = db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');
        for (const [key, value] of entries) {
          if (value === null) del.run(key);
          else put.run(key, value);
        }
      } finally {
        db.close();
      }
    };
    setMeta([['setting:codex_model', null], ['setting:codex_effort', null]]);

    const headers = { authorization: `Bearer ${apiKey}` };
    const { body: status } = await get('/api/instances/alpha/status', headers);
    assert.equal(status.router.model, null);
    assert.equal(status.router.resolvedModel, 'gpt-6.2-astra');
    assert.equal(status.router.defaultEffort, 'medium');
    assert.equal(status.worker.followsRouter, true);
    assert.equal(status.worker.model, null);
    assert.equal(status.worker.modelSource, 'default');
    assert.equal(status.worker.resolvedModel, 'gpt-6.2-astra');
    assert.equal(status.worker.effort, null);
    assert.equal(status.worker.effortSource, 'default');
    assert.equal(status.worker.defaultEffort, 'medium');

    // When router has an explicit model/effort and worker follows on the same runtime, worker inherits them.
    setMeta([['setting:codex_model', 'gpt-6.2-sol'], ['setting:codex_effort', 'high']]);
    const { body: runtimeView } = await get('/api/instances/alpha/runtime', headers);
    assert.equal(runtimeView.worker.model, 'gpt-6.2-sol');
    assert.equal(runtimeView.worker.modelSource, 'router');
    assert.equal(runtimeView.worker.effort, 'high');
    assert.equal(runtimeView.worker.effortSource, 'router');

    // Explicit worker override on a different model takes precedence and does not inherit the router model's default effort.
    setMeta([['setting:worker_model:codex', 'gpt-6.1-sol'], ['setting:worker_model:claude', 'opus'], ['setting:worker_effort:claude', 'high']]);
    const { body: withOverride } = await get('/api/instances/alpha/status', headers);
    assert.equal(withOverride.worker.model, 'gpt-6.1-sol');
    assert.equal(withOverride.worker.modelSource, 'set');
    assert.equal(withOverride.worker.resolvedModel, null);
    assert.equal(withOverride.worker.effort, null);
    assert.equal(withOverride.worker.defaultEffort, null);

    // Runtime settings expose per-runtime saved worker overrides so switching Router runtime updates Worker display live.
    const { body: runtimeWithWorkerOverrides } = await get('/api/instances/alpha/runtime', headers);
    const claudeEntry = runtimeWithWorkerOverrides.runtimes.find((item) => item.id === 'claude');
    assert.equal(claudeEntry.workerModel, 'opus');
    assert.equal(claudeEntry.workerEffort, 'high');

    setMeta([['setting:worker_runtime', 'claude'], ['setting:worker_model:claude', null], ['setting:worker_effort:claude', null]]);
    const { body: otherRuntime } = await get('/api/instances/alpha/status', headers);
    assert.equal(otherRuntime.worker.runtime, 'claude');
    assert.equal(otherRuntime.worker.followsRouter, false);
    assert.equal(otherRuntime.worker.model, null);
    assert.equal(otherRuntime.worker.modelSource, 'default');
    assert.equal(otherRuntime.worker.resolvedModel, null);

    // Console router control endpoint also exposes resolvedModel and defaultEffort and normalizes canonical defaults.
    const logger = { warn() {}, error() {} };
    const runtime = {
      async snapshot() {
        return {
          runtime: 'pi',
          model: 'pi',
          resolvedModel: 'anthropic/claude-sonnet-4-6',
          effort: '',
          revision: 1,
          models: [{ id: 'anthropic/claude-sonnet-4-6', defaultEffort: 'medium', efforts: ['off', 'medium', 'high'] }],
        };
      },
    };
    const config = { dataDir, host: '127.0.0.1', port: 0, scheduler: 'workers' };
    const daemon = await startHttpApi({
      config, logger, store: {}, consoleRouter: createConsoleRouter({
        config, runtime, logger, ready: () => true, available: () => ({ pi: { available: true } }),
        record() {},
      }),
    });
    try {
      const { port } = daemon.address();
      const manifestValue = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      manifestValue.agents[0].port = port;
      fs.writeFileSync(manifest, JSON.stringify(manifestValue));
      const { body: { live } } = await get('/api/instances/alpha/router', headers);
      assert.equal(live.model, '');
      assert.equal(live.resolvedModel, 'anthropic/claude-sonnet-4-6');
      assert.equal(live.defaultEffort, 'medium');
    } finally {
      await new Promise((resolve) => daemon.close(resolve));
    }
  }, {
    apiKey,
    fetchImpl: async (url, init) => (String(url).endsWith('/health')
      ? new Response(JSON.stringify(health()), { status: 200 })
      : globalThis.fetch(url, init)),
  });
});


test('review flow orders scoped inbound and Bot deliveries, without duplicates or loss at cursor boundaries', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec(`
      ALTER TABLE connector_events ADD COLUMN connector_instance TEXT DEFAULT 'lark';
      ALTER TABLE connector_events ADD COLUMN root_id TEXT;
      ALTER TABLE connector_events ADD COLUMN thread_root_id TEXT;
      ALTER TABLE outbox ADD COLUMN conv_key TEXT;
      ALTER TABLE outbox ADD COLUMN inbound_seq INTEGER;
      ALTER TABLE outbox ADD COLUMN updated_at_ms INTEGER;
      ALTER TABLE task_inputs ADD COLUMN seq INTEGER;
      ALTER TABLE task_rounds ADD COLUMN origin_seq INTEGER;
      ALTER TABLE tasks ADD COLUMN origin_seq INTEGER;
    `);
    const add = db.prepare(`INSERT INTO connector_events
      (seq,event_id,content,source,kind,chat_id,message_id,thread_id,thread_root_id,create_time_ms)
      VALUES (?, ?, ?, 'lark','message.created','flow-chat',?,?,?,10000)`);
    for (let seq = 100; seq <= 146; seq += 1) {
      const thread = seq === 100 ? null : seq < 146 ? 'topic-one' : 'topic-two';
      add.run(seq, 'event-' + seq, seq === 105 ? '完整正文 '.repeat(500) : 'incoming ' + seq, 'message-' + seq,
        thread, seq === 100 ? null : 'message-100');
    }
    const out = db.prepare(`INSERT INTO outbox (id,action,payload_json,status,connector,chat_id,remote_message_id,
      created_at_ms,sent_at_ms,conv_key,inbound_seq) VALUES (?, 'message.reply', ?, ?, 'lark','flow-chat',?,10000,10000,?,?)`);
    out.run(200, JSON.stringify({text:'Bot reply'}), 'SENT', 'message-103', JSON.stringify(['lark','conversation',null,'flow-chat','topic-one']), 102);
    out.run(201, JSON.stringify({text:'Possibly sent'}), 'UNCERTAIN', null, null, 101);
    out.run(202, JSON.stringify({text:'Failed to send'}), 'FAILED', null, null, 101);
    out.run(203, JSON.stringify({text:'Other topic'}), 'SENT', null, null, 146);
    db.exec(`
      INSERT INTO connector_events
        (seq,event_id,content,source,connector_instance,kind,chat_id,message_id,thread_id,create_time_ms)
      VALUES (90,'slack-event','Slack message','slack','slack','message.created','flow-chat','message-103','topic-one',10000);
      INSERT INTO outbox (id,action,payload_json,status,connector,chat_id,remote_message_id,created_at_ms,sent_at_ms,conv_key,inbound_seq)
      VALUES (204,'message.reply','{"text":"Slack reply"}','SENT','slack','flow-chat','slack-reply',10001,10001,
              '["slack","conversation",null,"flow-chat","topic-one"]',90);
      WITH RECURSIVE newer(seq) AS (SELECT 301 UNION ALL SELECT seq+1 FROM newer WHERE seq<332)
      INSERT INTO connector_events (seq,event_id,content,source,kind,chat_id,message_id)
      SELECT seq,'event-'||seq,'Lark message','lark','message.created','lark-chat-'||seq,'message-'||seq FROM newer;
    `);
    db.close();

    const catalogPath = '/api/instances/alpha/review-inbox';
    const catalog = (await get(catalogPath)).body;
    assert.deepEqual(catalog.connectors, [
      { connector: 'lark', source: 'lark' },
      { connector: 'slack', source: 'slack' },
    ]);
    assert.ok(catalog.scopes.every(({ connector }) => connector === 'lark'));
    assert.equal(catalog.scopes[0].lastPreview, 'Lark message');
    assert.equal(catalog.scopes[0].lastAt, null);
    assert.equal(catalog.scopes[0].peerName ?? null, null);
    const slack = await get(catalogPath + '?connector=slack');
    assert.equal(slack.status, 200);
    assert.deepEqual(slack.body.scopes.map(({ connector, chat, thread }) => [connector, chat, thread]),
      [['slack', 'flow-chat', 'topic-one']]);
    assert.equal(slack.body.scopes[0].lastAt, 10001);
    assert.equal(slack.body.scopes[0].lastPreview, 'Slack reply');
    assert.equal(slack.body.nextBefore, null);
    assert.equal((await get(catalogPath + '?chat=flow-chat')).status, 400);
    const slackFlow = (await get('/api/instances/alpha/review-flow?connector=slack&chat=flow-chat&scope=thread&thread=topic-one')).body;
    assert.deepEqual(slackFlow.entries.map(({ seq, id }) => seq ?? id), [90, 204]);
    const route = '/api/instances/alpha/review-flow?connector=lark&chat=flow-chat';
    const newest = (await get(route + '&scope=thread&thread=topic-one')).body;
    const earliest = (await get(route + '&scope=thread&thread=topic-one&cursor=' + newest.next)).body;
    assert.equal(newest.entries.length, 40);
    assert.ok(newest.next);
    assert.equal(earliest.next, null);
    const entries = [...earliest.entries, ...newest.entries];
    assert.equal(entries[0].seq, 100, 'thread includes the root');
    assert.equal(entries.filter(({seq}) => seq === 103).length, 0, 'a Bot echo is represented once');
    assert.equal(entries.find(({seq}) => seq === 105).content.text.length, '完整正文 '.repeat(500).trim().length);
    assert.deepEqual(entries.filter(({source}) => source === 'outbox').map(({id, inboundSeq, status}) => [id,inboundSeq,status]),
      [[200,102,'SENT'],[201,101,'UNCERTAIN']]);
    assert.equal(new Set(entries.map(({source,id,seq}) => source + ':' + (id ?? seq))).size, 47);
    assert.deepEqual((await get(route + '&scope=main')).body.entries.map(({seq}) => seq), [100]);
    assert.equal((await get(route + '&scope=thread')).status, 400);
    assert.equal((await get(route + '&cursor=garbage')).status, 400);
  });
});

test('review-inbox uses later Bot outbox replies for directory lastAt and lastPreview while preserving p2p peerName', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec(`
      ALTER TABLE connector_events ADD COLUMN connector_instance TEXT DEFAULT 'lark';
      ALTER TABLE connector_events ADD COLUMN event_json TEXT;
      ALTER TABLE outbox ADD COLUMN conv_key TEXT;
      ALTER TABLE outbox ADD COLUMN inbound_seq INTEGER;
      INSERT INTO connector_events (seq, event_id, content, source, connector_instance, kind, chat_id, chat_type, message_id, event_json, create_time_ms)
      VALUES (401, 'ev-dm-1', '10:00 inbound question', 'lark', 'lark', 'message.created', 'oc_dm_newer', 'p2p', 'om_dm_1', '{"actor":{"name":"Alice"}}', 100000);
      INSERT INTO outbox (id, action, payload_json, status, connector, chat_id, remote_message_id, created_at_ms, sent_at_ms, inbound_seq)
      VALUES
        (301, 'message.reply', '{"text":"10:05 Bot reply"}', 'SENT', 'lark', 'oc_dm_newer', 'om_bot_301', 105000, 105000, 401),
        (302, 'message.reply', '{"text":"10:09 failed reply"}', 'FAILED', 'lark', 'oc_dm_newer', NULL, 109000, 109000, 401);
    `);
    db.close();

    const res = await get('/api/instances/alpha/review-inbox?connector=lark');
    assert.equal(res.status, 200);
    const dm = res.body.scopes.find((item) => item.chat === 'oc_dm_newer');
    assert.ok(dm);
    assert.equal(dm.lastAt, 105000);
    assert.equal(dm.lastPreview, '10:05 Bot reply');
    assert.equal(dm.peerName, 'Alice');
  });
});


test('a secondary batch member has a focused trace and shared input evidence without inheriting the primary decision', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec(`
      ALTER TABLE connector_events ADD COLUMN connector_instance TEXT DEFAULT 'lark';
      ALTER TABLE task_inputs ADD COLUMN seq INTEGER;
      ALTER TABLE task_rounds ADD COLUMN origin_seq INTEGER;
      ALTER TABLE tasks ADD COLUMN origin_seq INTEGER;
      INSERT INTO activities(kind,title,inbound_seq,detail_json,occurred_at_ms)
        VALUES ('agent.steered','batch',20,'{"inboundSeqs":[20,21]}',100),
               ('agent.steered','invalid',20,'{"inboundSeqs":22}',102),
               ('agent.steered','invalid',20,'{broken',103),
               ('agent.steered','empty',20,'null',103),
               ('agent.turn_completed','done',20,'{"inboundSeqs":[20,21]}',104);
      INSERT INTO decisions VALUES ('lark','e20',20,'scope','silent',110,NULL);
    `);
    db.close();

    const focus = await get('/api/instances/alpha/activity?seq=21');
    assert.equal(focus.status, 200);
    assert.equal(focus.body.activities[0].kind, 'agent.turn_started');
    assert.equal(focus.body.activities.at(-1).kind, 'agent.turn_completed');
    assert.ok(focus.body.activities.some(row => row.kind === 'agent.steered' && row.detail.inboundSeqs?.includes?.(21)));
    assert.deepEqual(focus.body.activities.find(row => row.title === 'empty')?.detail, {});
    const inbox = await get('/api/instances/alpha/review-inbox?connector=lark&chat=oc_1');
    assert.equal(inbox.status, 200);
    const bySeq = new Map(inbox.body.entries.map(row => [row.seq, row]));
    assert.equal(bySeq.get(21).routerInput, true);
    assert.equal(bySeq.get(21).ledger, null);
    assert.equal(bySeq.get(20).ledger, 'silent');
    assert.equal(bySeq.get(22).routerInput, false);
    assert.equal((await get('/api/instances/alpha/review-inbox?thread=alone')).status, 400);
  });
});

test('the decision evidence endpoint validates its lookup and returns missing cases', async () => {
  await withConsole(async ({ get }) => {
    for (const query of ['', 'seq=1&task=t1', 'seq=1&round=1', 'task=invalid', 'seq=1&phase=invalid']) {
      assert.equal((await get('/api/instances/alpha/review-case?' + query)).status, 400);
    }
    assert.equal((await get('/api/instances/alpha/review-case?seq=999')).status, 404);
  });
});

test('console decodes percent-encoded chat ids such as WeChat and doc comment ids', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const weixinId = 'o9cq800ewtWGzqezRzf0L567QVY8@im.wechat';
    const docId = 'doc:docx:token123';
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.prepare(`INSERT INTO connector_events(seq, event_id, content, source, sender_id, sender_type, message_id, kind, chat_id, chat_type, create_time_ms)
      VALUES (?, ?, ?, ?, ?, 'user', ?, 'message.created', ?, ?, ?)`)
      .run(50, 'ev_wx', '招行卡能付吗', 'weixin', weixinId, 'wx_1', weixinId, 'p2p', NOW - 5_000);
    db.prepare(`INSERT INTO outbox(id, action, payload_json, status, connector, chat_id, created_at_ms, sent_at_ms)
      VALUES (?, 'message.send', ?, 'SENT', 'weixin', ?, ?, ?)`)
      .run(50, JSON.stringify({ chat_id: weixinId, text: '可以的' }), weixinId, NOW - 4_000, NOW - 4_000);
    db.prepare(`INSERT INTO connector_events(seq, event_id, content, source, sender_id, sender_type, message_id, kind, chat_id, chat_type, create_time_ms)
      VALUES (?, ?, ?, ?, ?, 'user', ?, 'message.created', ?, ?, ?)`)
      .run(51, 'ev_doc', '这里改一下', 'lark', 'ou_1', 'dm_1', docId, 'doc_comment', NOW - 3_000);
    db.close();

    const wx = await get(`/api/instances/alpha/chats/${encodeURIComponent(weixinId)}`);
    assert.equal(wx.status, 200);
    assert.equal(wx.body.id, weixinId);
    assert.deepEqual(wx.body.messages.map((item) => item.text), ['招行卡能付吗', '可以的']);

    const doc = await get(`/api/instances/alpha/chats/${encodeURIComponent(docId)}`);
    assert.equal(doc.status, 200);
    assert.equal(doc.body.id, docId);
    assert.equal(doc.body.messages[0].text, '这里改一下');

    assert.equal((await get('/api/instances/alpha/chats/%ZZ')).status, 404);
    assert.equal((await get('/api/instances/alpha/chats/..%2Fetc')).status, 404);
  });
});

test('console reads active agy worker sessions via last_session before native_session is committed', async () => {
  await withConsole(async ({ get, dataDir, root }) => {
    const convId = 'conv-live-agy-1';
    const logsDir = path.join(root, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '[task t244] export frontend' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Tests are passing.' }),
    ].join('\n') + '\n');

    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec('ALTER TABLE tasks ADD COLUMN last_session TEXT');
    db.prepare(`INSERT INTO tasks(id, title, status, runtime, model, effort, session_id, workdir, requester_name, turns, created_at_ms, updated_at_ms, native_session, last_session)
      VALUES ('t244', 'export frontend', 'running', 'agy', 'gemini-4-neon-high', '', 'sid-244', '/tmp/t244', 'Ada', 1, ?, ?, NULL, ?)`)
      .run(NOW - 10_000, NOW - 1_000, convId);
    db.close();

    const task = await get('/api/instances/alpha/tasks/t244');
    assert.equal(task.status, 200);
    assert.equal(task.body.hasSession, true);

    const session = await get('/api/instances/alpha/tasks/t244/session');
    assert.equal(session.status, 200);
    assert.equal(session.body.state, 'ok');
    assert.equal(session.body.runtime, 'agy');
    assert.deepEqual(session.body.entries, [
      { role: 'input', text: '[task t244] export frontend' },
      {
        role: 'tool',
        text: 'run_command {"CommandLine":"npm test"}',
        totalCalls: 1,
        omittedCalls: 0,
        toolCounts: { run_command: 1 },
        calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
      },
      { role: 'worker', text: 'Tests are passing.' },
    ]);

    const route = '/api/instances/alpha/tasks/t244/session';
    const file = path.join(logsDir, 'transcript_full.jsonl');
    const events = Array.from({ length: 200 }, (_, i) =>
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'step ' + i }));
    fs.appendFileSync(file, events.join('\n') + '\n');
    const { body: page } = await get(route);
    assert.equal(page.entries.length, 200);
    assert.equal(page.entries[0].text, 'step 0');
    const older = route + '?before=' + encodeURIComponent(page.nextBefore);
    const { body: first } = await get(older);
    assert.deepEqual(first.entries, session.body.entries);
    assert.equal(first.nextBefore, null);
    assert.equal((await get(route + '?before=invalid')).status, 409);

    // Old databases can retain the previous runtime's session after a handover.
    const moved = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    moved.exec("CREATE TABLE task_handovers(task_id TEXT, turn INTEGER)");
    moved.exec("INSERT INTO task_handovers VALUES ('t244', 1)");
    moved.exec("UPDATE tasks SET runtime = 'claude' WHERE id = 't244'");
    moved.close();
    assert.equal((await get('/api/instances/alpha/tasks/t244')).body.hasSession, false);
    const stale = await get(older);
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'session_changed');
    assert.equal((await get('/api/instances/alpha/tasks/t244/session')).body.state, 'none');
  });
});

test('console reads Qoder sessions from the configured site and directory', async () => {
  await withConsole(async ({ get, dataDir, manifest, root }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    db.exec("UPDATE tasks SET runtime = 'qoder', native_session = 'session-q' WHERE id = 't1'");
    db.close();
    const config = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    for (const [site, key] of [['cn', 'QODERCN_CONFIG_DIR'], ['global', 'QODER_CONFIG_DIR']]) {
      config.env.OV_SUPERAGENT_QODER_SITE = site;
      config.env[key] = path.join(root, site);
      fs.writeFileSync(manifest, JSON.stringify(config));
      const dir = path.join(config.env[key], 'projects', 'worker');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session-q.jsonl'), JSON.stringify({ type: 'user', message: { content: site } }));
      const { body } = await get('/api/instances/alpha/tasks/t1/session');
      assert.equal(body.state, 'ok');
      assert.deepEqual(body.entries, [{ role: 'input', text: site }]);
    }
  });
});

test('console stops waiting or running tasks via the daemon and gates read-only consoles', async () => {
  const apiKey = 'console-stop-key';
  await withConsole(async ({ get, post, manifest, dataDir }) => {
    const state = new Map([
      ['t56', { id: 't56', title: '核对旧文档与新需求页的归属', status: 'waiting', ended_at_ms: null }],
    ]);
    const stopCalls = [];
    const tasksStub = {
      get: (id) => state.get(id) ?? null,
      isLive: (task) => !['done', 'blocked', 'dropped', 'failed', 'stopped'].includes(task.status),
      stop: (id, reason) => {
        stopCalls.push([id, reason]);
        const item = state.get(id);
        item.status = 'stopped';
        item.ended_at_ms = NOW;
        return item;
      },
    };
    const logger = { warn() {}, error() {} };
    const config = { dataDir, host: '127.0.0.1', port: 0, scheduler: 'workers' };
    const daemon = await startHttpApi({
      config, logger, store: {}, consoleRouter: createConsoleRouter({
        config, logger, ready: () => true, available: () => ({}),
        runtime: { async snapshot() { return { runtime: 'codex', model: '', effort: '', revision: 0, models: [] }; } },
        record() {},
        tasks: tasksStub,
      }),
    });
    try {
      const { port } = daemon.address();
      const manifestValue = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      manifestValue.agents[0].port = port;
      fs.writeFileSync(manifest, JSON.stringify(manifestValue));

      const stopped = await post('/api/instances/alpha/tasks/t56/stop', { reason: 'no longer needed' });
      assert.equal(stopped.status, 200);
      assert.deepEqual(stopped.body, { ok: true, id: 't56', status: 'stopped', endedAt: NOW });
      assert.deepEqual(stopCalls, [['t56', 'console: no longer needed']]);

      const again = await post('/api/instances/alpha/tasks/t56/stop', {});
      assert.equal(again.status, 409);
      assert.equal(again.body.error, 'task_already_ended');

      const missing = await post('/api/instances/alpha/tasks/t99/stop', {});
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error, 'task_not_found');

      const list = await get('/api/instances/alpha/tasks', { authorization: `Bearer ${apiKey}` });
      assert.equal(list.status, 200);
      assert.equal(list.body.writable, true);
    } finally {
      await new Promise((resolve) => daemon.close(resolve));
    }
  }, { apiKey });

  // Without API key the console is read-only and refuses task stop.
  await withConsole(async ({ get, post }) => {
    const list = await get('/api/instances/alpha/tasks');
    assert.equal(list.body.writable, false);
    const refused = await post('/api/instances/alpha/tasks/t2/stop', {});
    assert.equal(refused.status, 403);
    assert.equal(refused.body.error, 'api_key_required');
  });
});

test('console exposes latest roundOpenedAt on tasks list and detail for duration display', async () => {
  await withConsole(async ({ get, dataDir }) => {
    const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
    try {
      db.prepare('INSERT INTO task_rounds(task_id, round, requester_name, opened_at_ms, ended_at_ms, outcome) VALUES (?, ?, ?, ?, ?, ?)')
        .run('t1', 1, 'Ada', NOW - 90_000, NOW - 60_000, 'done');
      db.prepare('INSERT INTO task_rounds(task_id, round, requester_name, opened_at_ms, ended_at_ms, outcome) VALUES (?, ?, ?, ?, ?, ?)')
        .run('t1', 2, 'Ada', NOW - 15_000, NOW - 3_000, 'done');
    } finally {
      db.close();
    }
    const { body: list } = await get('/api/instances/alpha/tasks');
    assert.equal(list.tasks.find((item) => item.id === 't1').roundOpenedAt, NOW - 15_000);
    assert.equal(list.tasks.find((item) => item.id === 't2').roundOpenedAt, null);
    const { body: detail } = await get('/api/instances/alpha/tasks/t1');
    assert.equal(detail.roundOpenedAt, NOW - 15_000);
  });
});

test('settings connection checks health and identity without opening the instance database', async () => {
  const calls = [];
  let health = 200, status = 200;
  const fetchImpl = async (url, options) => {
    const name = new URL(url).pathname;
    calls.push([options.method, name]);
    const code = name === '/health' ? health : status;
    return Response.json({ status: code === 200 ? 'ok' : 'error' }, { status: code });
  };
  await withConsole(async ({ get, post, manifest, root }) => {
    const file = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    file.agents[0].dataDir = path.join(root, 'no-db');
    fs.mkdirSync(file.agents[0].dataDir);
    fs.writeFileSync(manifest, JSON.stringify(file));
    const route = '/api/instances/alpha/openviking?view=connection';
    assert.deepEqual((await get(route)).body, { state: 'not_configured' });
    assert.deepEqual(calls, []);
    fs.writeFileSync(path.join(root, 'ov.json'), JSON.stringify({ url: 'http://ov.test' }));
    for (const [healthCode, statusCode, state] of [
      [200, 200, 'ok'], [200, 401, 'unauthorized'], [200, 403, 'unauthorized'],
      [200, 503, 'error'], [500, 200, 'unreachable'], [200, 200, 'ok'],
    ]) {
      health = healthCode;
      status = statusCode;
      calls.length = 0;
      assert.deepEqual((await get(route)).body, { state });
      assert.deepEqual(calls, health === 200 ? [['GET', '/health'], ['GET', '/api/v1/system/status']] : [['GET', '/health']]);
    }
    assert.equal((await get('/api/instances/alpha/openviking')).status, 503);
    assert.equal((await get('/api/instances/missing/openviking?view=connection')).status, 404);
    assert.equal((await post(route)).status, 404);
  }, { fetchImpl });
});

test('aggregated settings authenticate both endpoints, use one scan and match fresh Worker defaults', async () => {
  const apiKey = 'console-fixture-only';
  const headers = { authorization: 'Bearer ' + apiKey };
  await withConsole(async ({ get, manifest, dataDir }) => {
    let scans = 0;
    const logger = { warn() {}, error() {} };
    const config = { host: '127.0.0.1', port: 0, scheduler: 'workers', workerSlots: 4, workerReservedSlots: 1, dataDir };
    const live = { runtime: 'claude', model: 'sonnet', effort: '', revision: 1, models: [{ id: 'sonnet', efforts: [] }] };
    const workerSettings = new WorkerSettings({
      config, store: {}, router: () => ({ runtime: live.runtime, model: live.model, effort: '' }),
    });
    const consoleRouter = createConsoleRouter({
      config, logger, ready: () => true, tasks: {}, workerSettings, record() {},
      runtime: { async snapshot() { return { ...live }; } },
      available: () => { scans++; return { claude: { available: true } }; },
    });
    const daemon = await startHttpApi({ config, logger, store: {}, consoleRouter });
    try {
      const file = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      file.agents[0].port = daemon.address().port;
      fs.writeFileSync(manifest, JSON.stringify(file));
      const route = '/api/instances/alpha/router';
      assert.equal((await get(route + '?settings=1')).status, 401);
      assert.equal((await get('/api/instances/alpha/openviking?view=connection')).status, 401);
      assert.equal(scans, 0);
      const { initialWorker, ...rest } = (await get(route + '?settings=1', headers)).body.live;
      assert.equal(scans, 1);
      const worker = (await get('/api/instances/alpha/worker', headers)).body;
      assert.equal(initialWorker.defaults.supportsSlotUpdate, true);
      assert.deepEqual(initialWorker, { runtime: 'claude', defaults: worker, models: [] });
      assert.equal(scans, 1);
      assert.deepEqual(rest, (await get(route, headers)).body.live);
      assert.equal(scans, 2);
      live.model = 'opus';
      live.revision++;
      const refreshed = (await get(route + '?settings=1', headers)).body.live;
      assert.equal(scans, 3);
      assert.equal(refreshed.initialWorker.defaults.router.model, 'opus');
      assert.notEqual(refreshed.initialWorker.defaults.revision, worker.revision);
    } finally {
      await new Promise(resolve => daemon.close(resolve));
    }
  }, { apiKey });
});

test('read-only and no-key access do not disclose Worker state via the aggregate settings query', async () => {
  for (const [apiKey, readOnly] of [['test-fixture-readonly', true], [undefined, false]]) {
    await withConsole(async ({ get }) => {
      const headers = apiKey ? { authorization: 'Bearer ' + apiKey } : {};
      const basic = await get('/api/instances/alpha/router?settings=1', headers);
      assert.equal(basic.status, 200);
      assert.equal(basic.body.writable, false);
      assert.equal(basic.body.live, null);
      assert.equal((await get('/api/instances/alpha/worker', headers)).status, 403);
    }, { apiKey, readOnly });
  }
});
