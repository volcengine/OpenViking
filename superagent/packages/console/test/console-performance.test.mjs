// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { createConsoleServer } from '../src/console/server.mjs';
import { createLarkReader } from '../src/console/lark.mjs';
import { readReviewFlow, readReviewInbox } from '../src/console/review-cases.mjs';
import { createService } from '../src/console/service.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function httpRequest(url, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

function seedReviewDb(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE connector_events (
      seq INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL,
      source TEXT NOT NULL,
      connector_instance TEXT NOT NULL,
      kind TEXT NOT NULL,
      chat_id TEXT,
      chat_type TEXT,
      thread_id TEXT,
      thread_root_id TEXT,
      root_id TEXT,
      message_id TEXT,
      parent_id TEXT,
      sender_id TEXT,
      sender_type TEXT,
      message_type TEXT,
      content TEXT,
      mentions_json TEXT,
      status TEXT,
      filter_reason TEXT,
      listen TEXT,
      create_time_ms INTEGER,
      received_at_ms INTEGER,
      event_json TEXT,
      conv_key TEXT
    );
    CREATE INDEX connector_events_chat ON connector_events(chat_id, seq);
    CREATE INDEX connector_events_sender ON connector_events(connector_instance, sender_id, seq);
    CREATE TABLE outbox (
      id INTEGER PRIMARY KEY,
      connector TEXT NOT NULL,
      chat_id TEXT,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      payload_json TEXT,
      remote_message_id TEXT,
      inbound_seq INTEGER,
      conv_key TEXT,
      attempt_count INTEGER DEFAULT 1,
      last_error TEXT,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      sent_at_ms INTEGER
    );
    CREATE INDEX outbox_chat_updated ON outbox(chat_id, updated_at_ms);
    CREATE TABLE activities (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      category TEXT,
      severity TEXT,
      title TEXT,
      summary TEXT,
      status TEXT,
      inbound_seq INTEGER,
      outbox_id INTEGER,
      turn_id TEXT,
      conv_key TEXT,
      source_type TEXT,
      source_name TEXT,
      detail_json TEXT,
      occurred_at_ms INTEGER
    );
    CREATE INDEX activities_inbound ON activities(inbound_seq, id);
    CREATE INDEX activities_kind ON activities(kind, id DESC);
    CREATE INDEX activities_time ON activities(occurred_at_ms DESC, id DESC);
    CREATE TABLE decisions (
      connector_instance TEXT NOT NULL,
      event_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      outcome TEXT,
      decided_at_ms INTEGER,
      covered_by TEXT,
      PRIMARY KEY (connector_instance, event_id)
    );
    CREATE TABLE chat_sources (
      chat_id TEXT PRIMARY KEY,
      chat_type TEXT,
      name TEXT
    );
  `);
  const insertEvent = db.prepare(`
    INSERT INTO connector_events (
      seq, event_id, source, connector_instance, kind, chat_id, chat_type,
      thread_id, message_id, sender_id, sender_type, message_type, content,
      create_time_ms, received_at_ms, event_json
    ) VALUES (?, ?, 'lark', 'lark', 'message.created', ?, ?, ?, ?, 'u1', 'user', 'text', ?, ?, ?, ?)
  `);
  const insertOutbox = db.prepare(`
    INSERT INTO outbox (
      id, connector, chat_id, action, status, payload_json, remote_message_id,
      inbound_seq, conv_key, created_at_ms, updated_at_ms, sent_at_ms
    ) VALUES (?, 'lark', ?, 'message.reply', 'SENT', ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertActivity = db.prepare(`
    INSERT INTO activities (id, kind, inbound_seq, detail_json, occurred_at_ms)
    VALUES (?, ?, ?, ?, ?)
  `);

  const base = 1_700_000_000_000;
  // Inbound with NULL message_id must remain visible even when outbox has sent rows.
  insertEvent.run(1, 'e1', 'oc_p2p', 'p2p', null, null, 'null message id event', base + 1000, base + 1000, JSON.stringify({ actor: { name: 'Alice' } }));
  // Inbound that matches an outbox remote_message_id (bot echo) must be deduplicated.
  insertEvent.run(2, 'e2', 'oc_p2p', 'p2p', null, 'om_bot_echo', 'bot echo text', base + 2000, base + 2000, null);
  // Batched inbound message whose turn activity has inbound_seq=NULL and lists seq=3 in inboundSeqs.
  insertEvent.run(3, 'e3', 'oc_p2p', 'p2p', null, 'om_user_3', 'batched user question', base + 3000, base + 3000, JSON.stringify({ actor: { name: 'Alice' } }));
  // Direct inbound message whose turn activity carries inbound_seq=4.
  insertEvent.run(4, 'e4', 'oc_p2p', 'p2p', null, 'om_user_4', 'direct user question', base + 4000, base + 4000, JSON.stringify({ actor: { name: 'Alice' } }));

  insertOutbox.run(10, 'oc_p2p', JSON.stringify({ text: 'bot echo text' }), 'om_bot_echo', 1, JSON.stringify(['lark', 'lark', 'p2p', 'oc_p2p']), base + 2000, base + 2000, base + 2000);
  insertOutbox.run(11, 'oc_p2p', JSON.stringify({ text: 'latest bot reply' }), 'om_bot_latest', 4, JSON.stringify(['lark', 'lark', 'p2p', 'oc_p2p']), base + 5000, base + 5000, base + 5000);

  insertActivity.run(100, 'agent.turn_started', null, JSON.stringify({ inboundSeqs: [3], input: '[chat=oc_p2p message_id=om_user_3 from=Alice] batched' }), base + 3100);
  insertActivity.run(101, 'agent.turn_started', 4, JSON.stringify({ inboundSeqs: [4], input: '[chat=oc_p2p message_id=om_user_4 from=Alice] direct' }), base + 4100);
  db.close();
}

test('review-inbox and review-flow preserve NULL message_id, deduplicate bot echoes, and resolve batched routerInput', (t) => {
  const dir = makeTempDir('superagent-review-perf-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'superagent.sqlite3');
  seedReviewDb(dbPath);
  const agent = { id: 'alpha', dataDir: dir };

  const inbox = readReviewInbox(agent);
  assert.equal(inbox.scopes.length, 1);
  assert.equal(inbox.scopes[0].chat, 'oc_p2p');
  assert.equal(inbox.scopes[0].lastPreview, 'latest bot reply');
  assert.equal(inbox.scopes[0].peerName, 'Alice');

  const flow = readReviewFlow(agent, { connector: 'lark', chat: 'oc_p2p', thread: null, main: false, cursor: null });
  const inboundSeqs = flow.entries.filter((entry) => entry.source === 'connector_events').map((entry) => entry.seq);
  const outboxIds = flow.entries.filter((entry) => entry.source === 'outbox').map((entry) => entry.id);
  // seq=1 (NULL message_id) is preserved; seq=2 (om_bot_echo) is deduplicated against outbox id=10.
  assert.deepEqual(inboundSeqs, [1, 3, 4]);
  assert.deepEqual(outboxIds, [10, 11]);

  const bySeq = new Map(flow.entries.filter((e) => e.source === 'connector_events').map((e) => [e.seq, e]));
  assert.equal(bySeq.get(1).routerInput, false);
  assert.equal(bySeq.get(3).routerInput, true);
  assert.equal(bySeq.get(4).routerInput, true);

  // Also verify chat-scoped review-inbox resolves batched routerInput identically.
  const chatInbox = readReviewInbox(agent, { connector: 'lark', chat: 'oc_p2p' });
  const inboxBySeq = new Map(chatInbox.entries.map((e) => [e.seq, e]));
  assert.equal(inboxBySeq.get(1).routerInput, false);
  assert.equal(inboxBySeq.get(3).routerInput, true);
  assert.equal(inboxBySeq.get(4).routerInput, true);
});

test('console HTTP server gzips large compressible responses and supports ETag/304 for static files', async (t) => {
  const dir = makeTempDir('superagent-http-perf-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  const largeScript = `// static asset\nconst data = ${JSON.stringify('x'.repeat(8192))};\n`;
  fs.writeFileSync(path.join(publicDir, 'app.js'), largeScript);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html><title>ok</title>');

  const manifestPath = path.join(dir, 'deployment.json');
  const dataDir = path.join(dir, 'data', 'alpha');
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'superagent.sqlite3'));
  db.exec(`
    CREATE TABLE activities (
      id INTEGER PRIMARY KEY, kind TEXT, category TEXT, severity TEXT, title TEXT,
      summary TEXT, status TEXT, inbound_seq INTEGER, outbox_id INTEGER,
      source_type TEXT, source_name TEXT, conv_key TEXT, detail_json TEXT, occurred_at_ms INTEGER
    );
    CREATE TABLE connector_events (seq INTEGER PRIMARY KEY, chat_id TEXT, source TEXT);
    CREATE TABLE chat_sources (chat_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  const insert = db.prepare('INSERT INTO activities (id, kind, title, summary, detail_json, occurred_at_ms) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 25; i += 1) {
    insert.run(i, 'agent.note', `Note ${i}`, 'repeated summary text '.repeat(12), JSON.stringify({ info: 'payload '.repeat(20) }), 1_700_000_000_000 + i);
  }
  db.close();
  fs.writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    defaultInstance: 'alpha',
    env: {},
    agents: [{
      id: 'alpha',
      displayName: 'Alpha',
      profile: 'cli_alpha',
      port: 3738,
      channel: 'lark',
      connectors: ['lark'],
      scheduler: 'workers',
      dataDir,
      ovConfig: path.join(dir, 'missing-ov.conf'),
      workspace: path.join(dir, 'ws'),
      model: 'gpt-5.6-sol',
    }],
  }));

  const env = { ...process.env, OV_SUPERAGENT_CONFIG: manifestPath, HOME: dir };
  const consoleServer = await createConsoleServer({ port: 0, host: '127.0.0.1', apiKey: null, env, publicDir });
  t.after(() => consoleServer.close());

  // Large API JSON is gzipped when client accepts gzip, keeping no-store.
  const apiUrl = `${consoleServer.url}api/instances/alpha/activity`;
  const gzApi = await httpRequest(apiUrl, { headers: { 'accept-encoding': 'gzip, deflate' } });
  assert.equal(gzApi.status, 200);
  assert.equal(gzApi.headers['content-encoding'], 'gzip');
  assert.equal(gzApi.headers['cache-control'], 'no-store');
  assert.match(gzApi.headers.vary ?? '', /accept-encoding/i);
  const decoded = JSON.parse(gunzipSync(gzApi.body).toString('utf8'));
  assert.equal(decoded.activities.length, 25);
  assert.ok(gzApi.body.length < Buffer.byteLength(JSON.stringify(decoded)));

  // Raw clients without Accept-Encoding: gzip (or gzip;q=0) receive plain JSON.
  const plainApi = await httpRequest(apiUrl, { headers: { 'accept-encoding': 'gzip;q=0' } });
  assert.equal(plainApi.status, 200);
  assert.equal(plainApi.headers['content-encoding'], undefined);
  assert.equal(JSON.parse(plainApi.body.toString('utf8')).activities.length, 25);

  // Small JSON responses (< 1 KB) stay uncompressed.
  const ready = await httpRequest(`${consoleServer.url}ready`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(ready.status, 200);
  assert.equal(ready.headers['content-encoding'], undefined);

  // Static frontend files return weak ETag + no-cache + Vary, gzip when accepted, and 304 on If-None-Match.
  const jsUrl = `${consoleServer.url}app.js`;
  const firstJs = await httpRequest(jsUrl, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(firstJs.status, 200);
  assert.equal(firstJs.headers['cache-control'], 'no-cache');
  assert.equal(firstJs.headers['content-encoding'], 'gzip');
  assert.match(firstJs.headers.etag ?? '', /^W\/"[^"]+"$/);
  assert.match(firstJs.headers.vary ?? '', /accept-encoding/i);
  assert.equal(gunzipSync(firstJs.body).toString('utf8'), largeScript);

  const notModified = await httpRequest(jsUrl, { headers: { 'if-none-match': firstJs.headers.etag } });
  assert.equal(notModified.status, 304);
  assert.equal(notModified.body.length, 0);
  assert.match(notModified.headers.vary ?? '', /accept-encoding/i);

  const strongTag = firstJs.headers.etag.replace(/^W\//, '');
  const strongMatch = await httpRequest(jsUrl, { headers: { 'if-none-match': strongTag } });
  assert.equal(strongMatch.status, 304);
  assert.match(strongMatch.headers.vary ?? '', /accept-encoding/i);

  const headRes = await httpRequest(jsUrl, { method: 'HEAD', headers: { 'accept-encoding': 'gzip' } });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body.length, 0);
  assert.equal(headRes.headers['content-encoding'], 'gzip');

  // Compression failures are caught inside the HTTP error boundary instead of leaking unhandled rejections.
  const logged = [];
  const failingServer = await createConsoleServer({
    port: 0,
    host: '127.0.0.1',
    apiKey: null,
    env,
    publicDir,
    logger: { error: (message, fields) => logged.push({ message, fields }) },
    gzipImpl: async () => { throw new Error('gzip_boom'); },
  });
  t.after(() => failingServer.close());
  const failedGz = await httpRequest(`${failingServer.url}app.js`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(failedGz.status, 500);
  assert.deepEqual(JSON.parse(failedGz.body.toString('utf8')), { error: 'internal_error' });
  assert.equal(logged.length, 1);
  assert.equal(logged[0].message, 'console_request_failed');
});

test('service caches log file path across polls, invalidates when missing, and invalidates pm2 cache on action', async (t) => {
  const dir = makeTempDir('superagent-svc-perf-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const release = path.join(dir, 'releases', '0.5.8');
  fs.mkdirSync(release, { recursive: true });
  const releaseLink = path.join(dir, 'current');
  fs.symlinkSync(release, releaseLink, process.platform === 'win32' ? 'junction' : 'dir');

  let logFile = path.join(dir, 'alpha-out.log');
  fs.writeFileSync(logFile, 'first line\n');

  let jlistCalls = 0;
  let busyJob = null;
  const jobs = {
    list: () => [],
    busy: () => busyJob,
    start: (action, target) => ({ job: { id: 'j1', action, target, status: 'running', createdAt: new Date().toISOString() } }),
  };
  const service = createService({
    env: { ...process.env, PM2_HOME: path.join(dir, 'pm2') },
    jobs,
    releaseLink,
    execFileImpl: async (_bin, args) => {
      assert.equal(args[0], 'jlist');
      jlistCalls += 1;
      return {
        stdout: JSON.stringify([{
          name: 'superagent-alpha',
          pm2_env: { status: 'online', pm_out_log_path: logFile, pm_err_log_path: path.join(dir, 'alpha-err.log') },
        }]),
      };
    },
  });

  const agent = { id: 'alpha' };
  const first = await service.logs(agent, { stream: 'out' });
  assert.equal(first.lines.length, 1);
  assert.equal(jlistCalls, 1);

  // Subsequent log polls reuse the cached log path without invoking pm2 jlist.
  fs.appendFileSync(logFile, 'second line\n');
  const second = await service.logs(agent, { stream: 'out', after: first.next });
  assert.equal(second.lines.length, 1);
  assert.equal(second.lines[0].text, 'second line');
  assert.equal(jlistCalls, 1);

  // If the cached log file disappears, logs() invalidates and queries pm2 again.
  const nextLog = path.join(dir, 'alpha-out-rotated.log');
  fs.writeFileSync(nextLog, 'rotated line\n');
  fs.unlinkSync(logFile);
  logFile = nextLog;
  // Starting an action also invalidates the cached pm2 process list.
  service.act(agent, 'restart');
  const third = await service.logs(agent, { stream: 'out' });
  assert.equal(third.lines[0].text, 'rotated line');
  assert.equal(jlistCalls, 2);
});

test('service invalidates pm2 and log caches when a job settles and never caches failed pm2 reads', async (t) => {
  const dir = makeTempDir('superagent-svc-settle-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const release = path.join(dir, 'releases', '0.5.8');
  fs.mkdirSync(release, { recursive: true });
  const releaseLink = path.join(dir, 'current');
  fs.symlinkSync(release, releaseLink, process.platform === 'win32' ? 'junction' : 'dir');

  let pm2Status = 'online';
  let failNextPm2 = false;
  let jlistCalls = 0;
  let busyJob = 'j1';
  let jobList = [{ id: 'j1', action: 'stop', target: 'alpha', status: 'running', createdAt: new Date().toISOString() }];
  let logFile = path.join(dir, 'alpha-before.log');
  fs.writeFileSync(logFile, 'before\n');

  const service = createService({
    env: { ...process.env, PM2_HOME: path.join(dir, 'pm2') },
    jobs: {
      list: () => jobList,
      busy: () => busyJob,
      start: () => { throw new Error('unused'); },
    },
    releaseLink,
    execFileImpl: async () => {
      jlistCalls += 1;
      if (failNextPm2) throw new Error('pm2 transient error');
      return {
        stdout: JSON.stringify([{
          name: 'superagent-alpha',
          pm2_env: { status: pm2Status, pm_out_log_path: logFile, pm_err_log_path: path.join(dir, 'alpha-err.log') },
        }]),
      };
    },
  });

  const agent = { id: 'alpha' };
  // Mid-job read caches the pre-stop online snapshot while busy.
  const midJob = await service.read(agent);
  assert.equal(midJob.process.state, 'online');
  assert.equal(jlistCalls, 1);
  // Log path is also cached before job settlement.
  assert.equal((await service.logs(agent, { stream: 'out' })).lines[0].text, 'before');

  // Job completes milliseconds later; pm2 is now stopped and log path rotated.
  busyJob = null;
  pm2Status = 'stopped';
  const afterLog = path.join(dir, 'alpha-after.log');
  fs.writeFileSync(afterLog, 'after\n');
  logFile = afterLog;
  jobList = [{
    id: 'j1', action: 'stop', target: 'alpha', status: 'succeeded',
    createdAt: jobList[0].createdAt, finishedAt: new Date().toISOString(),
  }];

  // Immediate post-settlement read MUST bypass the 3s idle TTL and reflect stopped state.
  const settled = await service.read(agent);
  assert.equal(settled.process.state, 'stopped');
  assert.equal(jlistCalls, 2);

  // Immediate log read after external job settlement refreshes the log path too.
  const settledLogs = await service.logs(agent, { stream: 'out' });
  assert.equal(settledLogs.lines[0].text, 'after');

  // Transient pm2 failure (null) is not retained across the 3s idle TTL.
  jobList = [...jobList, {
    id: 'j2', action: 'start', target: 'alpha', status: 'succeeded',
    createdAt: new Date().toISOString(), finishedAt: new Date(Date.now() + 10).toISOString(),
  }];
  failNextPm2 = true;
  const failed = await service.read(agent);
  assert.equal(failed.process.state, 'unknown');
  const callsAfterFail = jlistCalls;

  failNextPm2 = false;
  pm2Status = 'online';
  const recovered = await service.read(agent);
  assert.equal(recovered.process.state, 'online');
  assert.equal(jlistCalls, callsAfterFail + 1);
});

test('lark reader caches fetched avatars until TTL expires, retries failures, and refreshes LRU order on expiry', async () => {
  let clock = 1_000_000;
  const fetches = [];
  let shouldFail = true;
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const runner = async (args) => {
    if (args.includes('/open-apis/bot/v3/info')) {
      return { code: 0, stdout: JSON.stringify({ ok: true, data: { bot: { app_name: 'Bot', avatar_url: 'https://s1-imfile.feishucdn.com/bot.png' } } }) };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        data: {
          chats: [
            { chat_id: 'oc_1', name: 'G1', avatar: 'https://s1-imfile.feishucdn.com/g1.png' },
            { chat_id: 'oc_2', name: 'G2', avatar: 'https://s1-imfile.feishucdn.com/g2.png' },
            { chat_id: 'oc_3', name: 'G3', avatar: 'https://s1-imfile.feishucdn.com/g3.png' },
          ],
          has_more: false,
        },
      }),
    };
  };
  const fetchImpl = async (url) => {
    fetches.push(url);
    if (shouldFail) return { ok: false, status: 502, url, headers: new Headers({ 'content-type': 'text/plain' }), arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, url, headers: new Headers({ 'content-type': 'image/png' }), arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength) };
  };
  const lark = createLarkReader({ runner, now: () => clock, avatarCacheMax: 2 });
  const agent = { id: 'alpha', connectors: ['lark'], profile: 'p1' };

  // Failed avatar fetch is not cached.
  assert.equal(await lark.avatar(agent, 'oc_1', fetchImpl), null);
  assert.equal(fetches.length, 1);

  // Subsequent successful fetch is cached for 10 minutes.
  shouldFail = false;
  const first = await lark.avatar(agent, 'oc_1', fetchImpl);
  assert.equal(first?.type, 'image/png');
  assert.equal(fetches.length, 2);

  clock += 60_000;
  assert.equal((await lark.avatar(agent, 'oc_1', fetchImpl))?.type, 'image/png');
  assert.equal(fetches.length, 2);

  // Populate second slot with oc_2 at t + 5 min.
  clock += 4 * 60_000;
  assert.equal((await lark.avatar(agent, 'oc_2', fetchImpl))?.type, 'image/png');
  assert.equal(fetches.length, 3);

  // Advance past oc_1's 10-minute TTL (while oc_2 is still fresh) and refresh oc_1.
  // Refreshing expired oc_1 must move it to the MRU tail so inserting oc_3 evicts oc_2, not oc_1.
  clock += 6 * 60_000;
  assert.equal((await lark.avatar(agent, 'oc_1', fetchImpl))?.type, 'image/png');
  assert.equal(fetches.length, 4);

  assert.equal((await lark.avatar(agent, 'oc_3', fetchImpl))?.type, 'image/png');
  assert.equal(fetches.length, 5);

  // oc_1 was just refreshed -> must still be a cache hit!
  assert.equal((await lark.avatar(agent, 'oc_1', fetchImpl))?.type, 'image/png');
  assert.equal(fetches.length, 5);

  // oc_2 was evicted as LRU -> must fetch again.
  assert.equal((await lark.avatar(agent, 'oc_2', fetchImpl))?.type, 'image/png');
  assert.equal(fetches.length, 6);
});
