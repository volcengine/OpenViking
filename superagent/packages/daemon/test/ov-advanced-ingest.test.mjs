// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  OV_DEFAULT_PARENT,
  OV_DEFAULT_WATCH_INTERVAL_MINUTES,
  OV_MAX_WATCHES_PER_INSTANCE,
  OVToolClient,
} from '../src/ov-tools.mjs';
import { executeOVCommand } from '../src/ov-commands.mjs';
import {
  OV_NIGHTLY_INBOX_JOB,
  OV_NIGHTLY_INBOX_TIMER_ID,
  computeInboxFingerprint,
  createOVNightlyInboxFilter,
  ensureOVNightlyInboxTimer,
} from '../src/ov-nightly-inbox.mjs';
import { TimerConnector, TimerRepository, isSystemTimer } from '../src/timers.mjs';
import { parseCommand } from '../src/commands.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { Store } from '../src/store.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { chatEvent } from './event-fixture.mjs';
import { startMockEnv } from './mock-env.mjs';

function makeFakeOVServer(t, { user = 'owner' } = {}) {
  const state = {
    requests: [],
    tasks: new Map(),
    watches: new Map(),
    dirs: new Set(['viking://user/owner/resources/inbox']),
    missingUris: new Set(),
    tagsByUri: new Map(),
    nextTask: 1,
    nextWatch: 1,
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString('utf8');
      const isJson = String(req.headers['content-type'] ?? '').includes('application/json');
      const body = isJson && raw ? JSON.parse(raw) : null;
      state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      const send = (status, payload) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && url.pathname === '/api/v1/resources/temp_upload') {
        return send(200, { status: 'ok', result: { temp_file_id: 'upload_1' } });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/resources') {
        const id = `task-${state.nextTask++}`;
        const leaf = String(body.source_name || body.path || 'item').split('/').filter(Boolean).pop() || 'item';
        const targetUri = body.to
          ? body.to.replace(/^viking:\/\/~\//, 'viking://user/owner/')
          : `${(body.parent || OV_DEFAULT_PARENT).replace(/^viking:\/\/~\//, 'viking://user/owner/')}/${leaf}`;
        state.tasks.set(id, {
          task_id: id,
          task_type: 'add_resource',
          status: 'completed',
          resource_id: targetUri,
          result: { root_uri: targetUri },
          created_at: new Date().toISOString(),
        });
        if (body.watch_interval > 0) {
          const wid = `watch-${state.nextWatch++}`;
          state.watches.set(wid, {
            task_id: wid,
            path: body.path,
            to_uri: targetUri,
            watch_interval: body.watch_interval,
            is_active: body.is_active !== false,
            reason: body.reason || '',
            last_status: null,
            last_execution_time: null,
            last_error: null,
          });
        } else if (body.to) {
          // Real OV backend semantics (resource_service.py:517-522):
          // re-ingesting an explicit `to` with watch_interval=0 deactivates any existing Watch on `to`.
          for (const w of state.watches.values()) {
            if (w.to_uri === targetUri) w.is_active = false;
          }
        }
        return send(200, { status: 'ok', result: { task_id: id, root_uri: targetUri } });
      }
      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/tasks/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/v1/tasks/'.length));
        const task = state.tasks.get(id);
        if (!task) return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Task not found' } });
        return send(200, { status: 'ok', result: task });
      }
      if (req.method === 'POST' && /^\/api\/v1\/tasks\/[^/]+\/cancel$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.split('/')[4]);
        const task = state.tasks.get(id);
        if (!task) return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Task not found' } });
        task.status = 'cancelled';
        return send(200, { status: 'ok', result: task });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/tasks') {
        const statusFilter = url.searchParams.get('status');
        const typeFilter = url.searchParams.get('task_type');
        let items = [...state.tasks.values()];
        if (statusFilter) items = items.filter((item) => item.status === statusFilter);
        if (typeFilter) items = items.filter((item) => item.task_type === typeFilter);
        return send(200, { status: 'ok', result: items });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/watches') {
        const toUri = url.searchParams.get('to_uri');
        const activeOnly = url.searchParams.get('active_only') === 'true';
        if (toUri) {
          const norm = toUri.replace(/^viking:\/\/~\//, 'viking://user/owner/');
          const found = [...state.watches.values()].find((w) => w.to_uri === norm);
          if (!found) return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Not found' } });
          return send(200, { status: 'ok', result: found });
        }
        let items = [...state.watches.values()];
        if (activeOnly) items = items.filter((w) => w.is_active);
        return send(200, { status: 'ok', result: { tasks: items, total: items.length } });
      }
      if (req.method === 'PATCH' && url.pathname.startsWith('/api/v1/watches/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/v1/watches/'.length));
        const w = state.watches.get(id);
        if (!w) return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Not found' } });
        if (body.is_active !== undefined) w.is_active = body.is_active;
        if (body.watch_interval !== undefined) w.watch_interval = body.watch_interval;
        return send(200, { status: 'ok', result: w });
      }
      if (req.method === 'POST' && /^\/api\/v1\/watches\/[^/]+\/trigger$/.test(url.pathname)) {
        const id = decodeURIComponent(url.pathname.split('/')[4]);
        const w = state.watches.get(id);
        if (!w) return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Not found' } });
        w.last_execution_time = new Date().toISOString();
        w.last_status = 'completed';
        return send(200, { status: 'ok', result: { task_id: id, to_uri: w.to_uri, scheduled: true } });
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/v1/watches/')) {
        const id = decodeURIComponent(url.pathname.slice('/api/v1/watches/'.length));
        const w = state.watches.get(id);
        if (!w) return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Not found' } });
        state.watches.delete(id);
        return send(200, { status: 'ok', result: { task_id: id, to_uri: w.to_uri, deleted: true } });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/fs/tree') {
        const entries = [...state.dirs].map((uri) => ({
          uri,
          isDir: true,
          abstract: uri.endsWith('/pending-dir') ? '' : 'dir summary',
          ...(uri.endsWith('/k8s') ? { tags: ['topic=k8s', 'team=infra'] } : {}),
        }));
        return send(200, { status: 'ok', result: entries, has_more: false });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/fs/ls') {
        const targetUri = String(url.searchParams.get('uri') || '');
        if (/^viking:\/\/system(?:\/|$)/i.test(targetUri) && url.searchParams.get('include_tags') === 'true') {
          return send(400, { status: 'error', error: { code: 'INVALID_ARGUMENT', message: 'tags are not supported for namespace: system' } });
        }
        const reqTags = url.searchParams.getAll('tags');
        const allEntries = /^viking:\/\/system(?:\/|$)/i.test(targetUri)
          ? [{ uri: 'viking://system/info.md', name: 'info.md', isDir: false }]
          : [
            { uri: 'viking://user/owner/resources/k8s', name: 'k8s', isDir: true, tags: ['topic=k8s', 'team=infra'] },
            { uri: 'viking://user/owner/resources/docs', name: 'docs', isDir: true, tags: ['topic=docs'] },
          ];
        const filtered = reqTags.length
          ? allEntries.filter((e) => reqTags.every((t) => (e.tags ?? []).includes(t)))
          : allEntries;
        return send(200, { status: 'ok', result: filtered, has_more: false });
      }
      if (req.method === 'POST' && (url.pathname === '/api/v1/search/find' || url.pathname === '/api/v1/search/search')) {
        return send(200, {
          status: 'ok',
          result: {
            resources: [{ uri: 'viking://user/owner/resources/k8s/arch.md', score: 0.91, abstract: 'K8s arch', tags: ['topic=k8s'] }],
            total: 1,
          },
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/fs/stat') {
        const uri = String(url.searchParams.get('uri') || '').replace(/^viking:\/\/~\//, 'viking://user/owner/');
        if (state.missingUris.has(uri)) {
          return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'Not found' } });
        }
        return send(200, { status: 'ok', result: { uri, isDir: true } });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/fs/attrs/set_tags') {
        const uri = String(body.uri || '').replace(/^viking:\/\/~\//, 'viking://user/owner/');
        state.tagsByUri.set(uri, body.tags || []);
        return send(200, { status: 'ok', result: { uri, tags: body.tags || [] } });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/fs/mkdir') {
        const norm = body.uri.replace(/^viking:\/\/~\//, 'viking://user/owner/');
        state.dirs.add(norm);
        return send(200, { status: 'ok', result: { uri: norm } });
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/fs/mv') {
        const from = body.from_uri.replace(/^viking:\/\/~\//, 'viking://user/owner/');
        const to = body.to_uri.replace(/^viking:\/\/~\//, 'viking://user/owner/');
        for (const w of state.watches.values()) {
          if (w.to_uri === from) w.to_uri = to;
        }
        return send(200, { status: 'ok', result: { from, to } });
      }
      return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'unknown route' } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-adv-'));
      const configPath = path.join(dir, 'ov.conf');
      fs.writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, ...(user ? { user } : {}) }));
      t.after(() => {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      resolve({ state, configPath, dir });
    });
  });
}

describe('Advanced OpenViking ingest, watch, tasks, and guardrails', () => {
  it('defaults remote URLs to daily Watch (1440m), allows watch_interval=0 opt-out, and forwards advanced options', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    const wiki = await client.addResource({
      url: 'https://example.feishu.cn/wiki/abc123',
      to: 'viking://resources/team-wiki',
      tags: ['topic=wiki', 'team=core'],
      tag_mode: 'append',
      feishu_recursive: true,
      feishu_max_depth: 4,
      feishu_max_nodes: 80,
    });
    assert.equal(wiki.data.watch_interval, OV_DEFAULT_WATCH_INTERVAL_MINUTES);
    assert.equal(wiki.data.watch_enabled, true);
    const req1 = ov.state.requests.filter((r) => r.path === '/api/v1/resources').at(-1);
    assert.deepEqual(req1.body.tags, ['topic=wiki', 'team=core']);
    assert.equal(req1.body.tag_mode, 'append');
    assert.deepEqual(req1.body.args, { feishu_recursive: true, feishu_max_depth: 4, feishu_max_nodes: 80 });

    const repo = await client.addResource({
      url: 'https://github.com/example/repo',
      ignore_dirs: 'node_modules,dist',
      include: '*.md',
      exclude: '*.lock',
      watch_interval: 0,
    });
    assert.equal(repo.data.watch_interval, 0);
    assert.equal(repo.data.watch_enabled, false);
    const req2 = ov.state.requests.filter((r) => r.path === '/api/v1/resources').at(-1);
    assert.equal(req2.body.watch_interval, undefined);
    assert.equal(req2.body.ignore_dirs, 'node_modules,dist');
    assert.equal(req2.body.include, '*.md');
    assert.equal(req2.body.exclude, '*.lock');

    // Tag read & filter round-trip on find, search, and list
    const found = await client.find({ query: 'architecture', tags: ['k8s', 'team = infra'] });
    const findReq = ov.state.requests.filter((r) => r.path === '/api/v1/search/find').at(-1);
    assert.deepEqual(findReq.body.tags, ['topic=k8s', 'team=infra']);
    assert.ok(found.text.includes('[tags: topic=k8s]'));

    const searched = await client.search({ query: 'arch', search_type: 'keywords', tags: ['k8s'] });
    const searchReq = ov.state.requests.filter((r) => r.path === '/api/v1/search/search').at(-1);
    assert.deepEqual(searchReq.body.tags, ['topic=k8s']);
    assert.ok(searched.text.includes('[tags: topic=k8s]'));

    const listed = await client.list({ uri: 'viking://~/resources', tags: ['k8s'] });
    assert.equal(listed.data.entries.length, 1);
    assert.ok(listed.text.includes('tags: topic=k8s, team=infra'));
  });

  it('blocks unlimited crawling, static file watch, embedded credentials, and reserved targets', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });
    const file = path.join(ov.dir, 'notes.md');
    fs.writeFileSync(file, '# Static');

    await assert.rejects(() => client.addResource({ url: 'https://example.com', crawl_depth: -1 }), /unlimited crawling is not allowed/);
    await assert.rejects(() => client.addResource({ url: 'https://example.com', crawl_max_pages: -1 }), /unlimited crawling is not allowed/);
    await assert.rejects(() => client.addResource({ url: 'https://example.com', crawl_depth: 4 }), /between 0 and 3/);
    await assert.rejects(() => client.addResource({ url: 'https://example.com', crawl_max_pages: 51 }), /between 1 and 50/);
    await assert.rejects(() => client.addResource({ file_path: 'notes.md', workspace: ov.dir, watch_interval: 60 }), /cannot be enabled for static file uploads/);
    await assert.rejects(() => client.addResource({ url: 'https://user:secret@example.com/repo' }), /embedded username\/password/);
    await assert.rejects(
      () => client.addResource({ url: 'https://example.com/repo?token=tok_secret_123&api_key=key_456' }),
      (err) => /query parameter "token"/.test(err.message) && /query parameter "api_key"/.test(err.message) && !err.message.includes('tok_secret_123') && !err.message.includes('key_456'),
    );
    // Explicit owner override allows saving URLs with credentials when the owner insists
    const forcedCred = await client.addResource({ url: 'https://user:secret@example.com/repo', allow_embedded_credentials: true, watch_interval: 0 });
    assert.equal(forcedCred.data.embedded_credentials_allowed, true);
    assert.ok(forcedCred.data.task_id);
    const forcedQueryCred = await client.addResource({ url: 'https://example.com/repo?token=tok_secret_123', allow_embedded_credentials: true, watch_interval: 0 });
    assert.equal(forcedQueryCred.data.embedded_credentials_allowed, true);
    assert.ok(forcedQueryCred.data.task_id);
    await assert.rejects(() => client.addResource({ url: 'https://example.com', to: 'viking://~/memories/hack' }), (err) => err.code === 'openviking_reserved_target');
    await assert.rejects(() => client.addResource({ url: 'https://example.com', parent: 'viking://~/skills' }), (err) => err.code === 'openviking_reserved_target');

    // Static file without watch_interval succeeds with watch_enabled=false
    const staticRes = await client.addResource({ file_path: 'notes.md', workspace: ov.dir });
    assert.equal(staticRes.data.watch_enabled, false);
    assert.equal(staticRes.data.watch_interval, 0);
  });

  it('enforces Watch count limit and avoids duplicate Watch for the same source', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    const first = await client.addResource({ url: 'https://example.com/dup', to: 'viking://~/resources/dup' });
    assert.equal(first.data.watch_enabled, true);
    // Re-importing same source on exact `to` triggers existing active Watch instead of creating a duplicate or deactivating it
    const second = await client.addResource({ url: 'https://example.com/dup', to: 'viking://~/resources/dup' });
    assert.equal(second.data.watch_enabled, true);
    assert.equal(second.data.watch_triggered, true);
    assert.equal(ov.state.watches.size, 1);
    assert.equal([...ov.state.watches.values()][0].is_active, true);

    // Fill up to OV_MAX_WATCHES_PER_INSTANCE
    for (let i = 2; i <= OV_MAX_WATCHES_PER_INSTANCE; i++) {
      ov.state.watches.set(`w-${i}`, { task_id: `w-${i}`, path: `https://example.com/${i}`, to_uri: `viking://user/owner/resources/r${i}`, watch_interval: 1440, is_active: true });
    }
    // Default auto-watch degrades gracefully without blocking ordinary ingest
    const autoDegraded = await client.addResource({ url: 'https://example.com/overflow-auto' });
    assert.equal(autoDegraded.data.watch_enabled, false);
    assert.equal(autoDegraded.data.watch_limit_degraded, true);
    // Model-chosen positive watch_interval also soft-degrades cleanly at the 50-watch cap
    const explicitDegraded = await client.addResource({ url: 'https://example.com/overflow', watch_interval: 1440 });
    assert.equal(explicitDegraded.data.watch_enabled, false);
    assert.equal(explicitDegraded.data.watch_limit_degraded, true);
    assert.match(explicitDegraded.text, /Watch limit \(50\) reached.*one-off snapshot/i);
  });

  it('sanitizes taskStatus errors', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    ov.state.tasks.set('t-fail', {
      task_id: 't-fail',
      task_type: 'resource_ingest',
      status: 'failed',
      error: 'Fetch failed for https://internal.corp/secret at /home/user/private/file.txt token=sk-1234567890abcdef',
    });
    const st = await client.taskStatus({ task_id: 't-fail' });
    assert.equal(st.data.status, 'failed');
    assert.ok(!st.data.error.includes('internal.corp'));
    assert.ok(!st.data.error.includes('/home/user/private'));
    assert.ok(st.data.error.includes('[URL]') && st.data.error.includes('[PATH]'));
  });

  it('restricts /ov resources to owner private chats and rejects unsupported subcommands', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });
    await client.addResource({ url: 'https://example.com/doc', to: 'viking://~/resources/doc' });

    const ownerP2P = { chatType: 'p2p', senderType: 'user', senderId: 'ou_owner' };
    const groupEvent = { chatType: 'group', senderType: 'user', senderId: 'ou_owner' };
    const nonOwnerP2P = { chatType: 'p2p', senderType: 'user', senderId: 'ou_other' };
    const connectors = { isOwner: (e) => e.senderId === 'ou_owner' };

    assert.equal((await executeOVCommand({ arg: 'resources' }, { event: groupEvent, connectors, ovTools: client })).ok, false);
    assert.equal((await executeOVCommand({ arg: 'resources' }, { event: nonOwnerP2P, connectors, ovTools: client })).ok, false);
    assert.equal((await executeOVCommand({ arg: 'resources' }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal((await executeOVCommand({ arg: 'watch list' }, { event: ownerP2P, connectors, ovTools: client })).ok, false);
    assert.equal((await executeOVCommand({ arg: 'tasks list' }, { event: ownerP2P, connectors, ovTools: client })).ok, false);
  });

  it('rejects non-owner and external-chat resource ingestion & task status in ActionService', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-auth-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new Store(path.join(dir, 'state.db'));
    store.initializeCognition('agy', 'auth-1');
    const activeSeqs = new Set();
    const service = new ActionService({
      config: { workspace: dir, dataDir: dir },
      store,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      connectors: {
        isOwner: (ev) => ev.senderId === 'ou_owner',
        owner: () => ({ id: 'ou_owner' }),
        manifests: () => [],
      },
      ovTools: {
        addResource: async () => ({ text: 'ok', data: { task_id: 't1' } }),
        taskStatus: async ({ task_id }) => ({ text: `Task ${task_id}: completed`, data: { task_id, status: 'completed' } }),
      },
      hasTurnInput: (seq) => activeSeqs.has(seq),
    });

    const insertEvent = ({ id, senderId, external = false }) => {
      const normalized = normalizeEvent({
        connector: 'lark',
        instance: 'lark',
        id,
        kind: 'message.created',
        occurred_at: Date.now(),
        subject: { type: 'message', id },
        actor: { id: senderId, type: 'user' },
        content: { text: 'save this' },
        conversation: { id: external ? 'oc_ext' : 'oc_int', type: 'group', ...(external ? { external: true } : {}) },
        message: { id, type: 'text', mentions: [] },
      });
      const row = store.ingest(normalized).inbound;
      activeSeqs.add(row.seq);
      return row;
    };

    const nonOwner = insertEvent({ id: 'om_nonowner', senderId: 'ou_guest', external: false });
    await assert.rejects(
      () => service.call('openviking_add_resource', { url: 'https://example.com/a', decision_id: 'om_nonowner' }, { authority: 'auth-1' }),
      (err) => err.code === 'owner_required',
    );
    activeSeqs.delete(nonOwner.seq);

    const extOwner = insertEvent({ id: 'om_extowner', senderId: 'ou_owner', external: true });
    await assert.rejects(
      () => service.call('openviking_add_resource', { url: 'https://example.com/a', decision_id: 'om_extowner' }, { authority: 'auth-1' }),
      (err) => err.code === 'external_chat_forbidden',
    );
    await assert.rejects(
      () => service.call('openviking_task_status', { task_id: 't1' }, { authority: 'auth-1' }),
      (err) => err.code === 'external_chat_forbidden',
    );
    activeSeqs.delete(extOwner.seq);

    insertEvent({ id: 'om_intowner', senderId: 'ou_owner', external: false });
    const okAdd = await service.call('openviking_add_resource', { url: 'https://example.com/a', decision_id: 'om_intowner' }, { authority: 'auth-1' });
    assert.equal(okAdd.data.task_id, 't1');
    const okStatus = await service.call('openviking_task_status', { task_id: 't1' }, { authority: 'auth-1' });
    assert.equal(okStatus.data.status, 'completed');
  });
});

describe('PR #9792 Round 1 review fixes & /ov resources', () => {
  it('blocks external-chat workers and mixed-batch router turns from openviking_task_status (P0 #1)', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-p0-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = new Store(path.join(dir, 'state.db'));
    store.initializeCognition('agy', 'router-auth');
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, origin_seq INTEGER);
      CREATE TABLE IF NOT EXISTS task_inputs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, seq INTEGER);
    `);

    const activeSeqs = new Set();
    const workerAuthMap = new Map([['ext-worker-auth', 't_ext'], ['int-worker-auth', 't_int']]);
    const service = new ActionService({
      config: { workspace: dir, dataDir: dir },
      store,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      connectors: { isOwner: () => true, owner: () => ({ id: 'ou_owner' }), manifests: () => [] },
      ovTools: {
        taskStatus: async ({ task_id }) => ({ text: `Task ${task_id}: running`, data: { task_id, status: 'running' } }),
      },
      hasTurnInput: (seq) => activeSeqs.has(seq),
    });
    service.tasks = { workerFor: (auth) => workerAuthMap.get(auth) ?? null };

    const ingest = (id, external) => store.ingest(normalizeEvent({
      connector: 'lark',
      instance: 'lark',
      id,
      kind: 'message.created',
      occurred_at: Date.now(),
      subject: { type: 'message', id },
      actor: { id: 'ou_owner', type: 'user' },
      content: { text: 'check task' },
      conversation: { id: external ? 'oc_ext' : 'oc_int', type: 'group', ...(external ? { external: true } : {}) },
      message: { id, type: 'text', mentions: [] },
    })).inbound;

    const extRow = ingest('om_ext_1', true);
    const intRow = ingest('om_int_1', false);
    store.db.prepare('INSERT INTO tasks(id, origin_seq) VALUES (?, ?)').run('t_ext', extRow.seq);
    store.db.prepare('INSERT INTO tasks(id, origin_seq) VALUES (?, ?)').run('t_int', intRow.seq);

    // Even when Router turn has moved on to internal-only event, external worker is STILL blocked!
    activeSeqs.add(intRow.seq);
    const extWorkerTools = service.tools({ authority: 'ext-worker-auth' }).map((x) => x.name);
    assert.equal(extWorkerTools.includes('openviking_task_status'), false);
    await assert.rejects(
      () => service.call('openviking_task_status', { task_id: 't1' }, { authority: 'ext-worker-auth' }),
      (err) => err.code === 'external_chat_forbidden',
    );

    // Internal worker can see and call openviking_task_status
    const intWorkerTools = service.tools({ authority: 'int-worker-auth' }).map((x) => x.name);
    assert.equal(intWorkerTools.includes('openviking_task_status'), true);
    const okWorker = await service.call('openviking_task_status', { task_id: 't1' }, { authority: 'int-worker-auth' });
    assert.equal(okWorker.data.status, 'running');

    // Router mixed batch (internal + external in same turn) must ALSO be blocked!
    activeSeqs.add(extRow.seq);
    await assert.rejects(
      () => service.call('openviking_task_status', { task_id: 't1' }, { authority: 'router-auth' }),
      (err) => err.code === 'external_chat_forbidden',
    );
  });

  it('parses and redacts taskStatus execution_events (P1 #3)', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    // Verify execution_events parsing & error redaction (P1 #3)
    ov.state.tasks.set('task-ev', {
      task_id: 'task-ev',
      task_type: 'resource_ingest',
      status: 'failed',
      error: 'failed fetching https://secret.internal/x from /home/alice/key',
      execution_events: {
        items: [
          { seq: 1, recorded_at: '2026-12-23T08:00:00Z', kind: 'created', status: 'pending', stage: 'init', operation: null, error: null },
          { seq: 2, recorded_at: '2026-12-23T08:01:00Z', kind: 'failed', status: 'failed', stage: 'fetch', operation: 'download', error: 'Bearer sk-secret12345 at https://internal.corp/doc and /home/user/token' },
        ],
        dropped_count: 1,
        started_mid_task: false,
      },
    });
    const st = await client.taskStatus({ task_id: 'task-ev', include_events: true });
    assert.equal(st.data.execution_events.items.length, 2);
    assert.equal(st.data.execution_events.dropped_count, 1);
    assert.ok(!st.data.execution_events.items[1].error.includes('internal.corp'));
    assert.ok(!st.data.execution_events.items[1].error.includes('/home/user/token'));
    assert.ok(st.text.includes('Recent events (2, 1 dropped)'));
  });

  it('scopes duplicate Watch check when parent is explicit and reports existing watch (P2 #7)', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    const first = await client.addResource({ url: 'https://example.com/docs', parent: 'viking://~/resources/team-a' });
    assert.equal(first.data.watch_enabled, true);

    // Different explicit parent should NOT be suppressed by team-a watch
    const second = await client.addResource({ url: 'https://example.com/docs', parent: 'viking://~/resources/team-b' });
    assert.equal(second.data.watch_enabled, true);

    // Same explicit parent SHOULD detect duplicate and inform caller
    const dup = await client.addResource({ url: 'https://example.com/docs', parent: 'viking://~/resources/team-a' });
    assert.equal(dup.data.watch_enabled, false);
    assert.ok(dup.data.existing_watch_id);
    assert.ok(dup.text.includes('Existing Watch'));

    // Plain-word tags are auto-normalized to topic=<word>, spaces around '=' trimmed, malformed multi-'=' rejected
    const normTagRes = await client.addResource({ url: 'https://example.com/tags-ok', tags: ['plain-word', 'team = infra'], watch_interval: 0 });
    assert.ok(normTagRes.data.task_id);
    const lastReq = ov.state.requests.filter((r) => r.path === '/api/v1/resources').at(-1);
    assert.deepEqual(lastReq.body.tags, ['topic=plain-word', 'team=infra']);
    await assert.rejects(
      () => client.addResource({ url: 'https://example.com/tags-bad', tags: ['a=b=c'] }),
      (err) => err.code === 'invalid_input',
    );

    // At 50 watches: default auto-watch degrades gracefully, explicit watch_interval still rejects
    for (let i = 0; i < OV_MAX_WATCHES_PER_INSTANCE; i += 1) {
      ov.state.watches.set(`w-fill-${i}`, {
        task_id: `w-fill-${i}`,
        path: `https://example.com/fill/${i}`,
        to_uri: `viking://user/owner/resources/inbox/fill-${i}`,
        watch_interval: 1440,
        is_active: true,
      });
    }
    const degraded = await client.addResource({ url: 'https://example.com/new-auto' });
    assert.equal(degraded.data.watch_enabled, false);
    assert.equal(degraded.data.watch_limit_degraded, true);
    assert.ok(degraded.text.includes('Watch limit'));
    const degradedExplicit = await client.addResource({ url: 'https://example.com/new-explicit', watch_interval: 60 });
    assert.equal(degradedExplicit.data.watch_enabled, false);
    assert.equal(degradedExplicit.data.watch_limit_degraded, true);
    assert.ok(degradedExplicit.text.includes('Watch limit'));
  });

  it('unifies /ov commands with /ov resources and eliminates /w prefix conflict (P2 #8, #9, #10)', async (t) => {
    // /w uniquely resolves to /worker (no ambiguity!)
    assert.equal(parseCommand('/w').name, 'worker');
    assert.equal(parseCommand('/o resources').name, 'ov');
    assert.equal(parseCommand('/ov resources').name, 'ov');

    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });
    ov.state.dirs.add('viking://user/owner/resources/k8s');
    ov.state.dirs.add('viking://user/owner/resources/pending-dir');
    ov.state.watches.set('w1', {
      task_id: 'w1',
      path: 'https://example.com/k8s',
      to_uri: 'viking://user/owner/resources/k8s',
      watch_interval: 1440,
      is_active: true,
    });
    ov.state.tasks.set('t-run', { task_id: 't-run', status: 'running', task_type: 'add_resource', resource_id: 'viking://user/owner/resources/inbox/new-doc' });
    ov.state.tasks.set('t-fail', { task_id: 't-fail', status: 'failed', task_type: 'add_resource', resource_id: 'viking://user/owner/resources/inbox/bad', error: 'timeout https://secret.internal/x ssh://git@priv/repo /opt/secret/key' });
    // Non-resource tasks (session_commit / compile) must NOT leak into /ov resources
    ov.state.tasks.set('t-sess', { task_id: 't-sess', status: 'running', task_type: 'session_commit', resource_id: 'session-1' });
    ov.state.tasks.set('t-comp', { task_id: 't-comp', status: 'failed', task_type: 'compile', resource_id: 'compile-1', error: 'compile error' });
    // An in-progress directory without abstract should show [处理中] and NOT be duplicated in L0/L1 未就绪
    ov.state.dirs.add('viking://user/owner/resources/pending-inprog');
    ov.state.tasks.set('t-run-dir', { task_id: 't-run-dir', status: 'running', task_type: 'add_resource', resource_id: 'viking://user/owner/resources/pending-inprog' });

    const ownerEvent = { chatType: 'p2p', senderType: 'user', senderId: 'ou_owner' };
    const connectors = { isOwner: () => true };

    const resView = await executeOVCommand({ name: 'ov', arg: 'resources' }, { event: ownerEvent, connectors, ovTools: client });
    assert.equal(resView.ok, true);
    assert.ok(resView.text.includes('k8s/ [tags: topic=k8s, team=infra] [Watch: 运行中 1440m]'));
    assert.ok(resView.text.includes('pending-dir/ [L0/L1未就绪]'));
    assert.ok(resView.text.includes('正在排队/处理中（2 条）'));
    assert.ok(resView.text.includes('近期失败（1 条）'));
    assert.ok(!resView.text.includes('session_commit'));
    assert.ok(!resView.text.includes('compile-1'));
    assert.ok(!resView.text.includes('secret.internal'));
    assert.ok(!resView.text.includes('git@priv'));
    assert.ok(!resView.text.includes('/opt/secret'));
  });

  it('supports moving resources via openviking_write(move_from) with auto-mkdir and blocks reserved/non-owner/external/overlap/cross-user/missing moves', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });
    ov.state.watches.set('w-mv', {
      task_id: 'w-mv',
      path: 'https://example.com/k8s-arch',
      to_uri: 'viking://user/owner/resources/inbox/k8s-arch',
      watch_interval: 1440,
      is_active: true,
    });

    const moved = await client.moveResource({
      from_uri: 'viking://~/resources/inbox/k8s-arch',
      to_uri: 'viking://~/resources/k8s/k8s-arch',
    });
    assert.equal(moved.data.to_uri, 'viking://~/resources/k8s/k8s-arch');
    assert.ok(ov.state.dirs.has('viking://user/owner/resources/k8s'));
    assert.equal(ov.state.watches.get('w-mv').to_uri, 'viking://user/owner/resources/k8s/k8s-arch');

    // Moving back into inbox/ creates inbox parent if needed
    ov.state.dirs.delete('viking://user/owner/resources/inbox');
    const back = await client.moveResource({
      from_uri: 'viking://~/resources/k8s/k8s-arch',
      to_uri: 'viking://~/resources/inbox/k8s-arch',
    });
    assert.equal(back.data.to_uri, 'viking://~/resources/inbox/k8s-arch');
    assert.ok(ov.state.dirs.has('viking://user/owner/resources/inbox'));

    // Subtree overlap must be rejected BEFORE any mkdir/mv
    const mkdirBeforeOverlap = ov.state.requests.filter((r) => r.path === '/api/v1/fs/mkdir').length;
    await assert.rejects(
      () => client.moveResource({ from_uri: 'viking://~/resources/k8s', to_uri: 'viking://~/resources/k8s/sub/k8s' }),
      (err) => err.code === 'invalid_input',
    );
    await assert.rejects(
      () => client.moveResource({ from_uri: 'viking://~/resources/k8s/sub', to_uri: 'viking://~/resources/k8s' }),
      (err) => err.code === 'invalid_input',
    );
    assert.equal(ov.state.requests.filter((r) => r.path === '/api/v1/fs/mkdir').length, mkdirBeforeOverlap);

    // Missing source (404 from fs/stat) must fail BEFORE mkdir so no orphan dir is created
    ov.state.missingUris.add('viking://user/owner/resources/inbox/missing-doc');
    await assert.rejects(
      () => client.moveResource({ from_uri: 'viking://~/resources/inbox/missing-doc', to_uri: 'viking://~/resources/orphan-dir/missing-doc' }),
      (err) => err.code === 'openviking_not_found',
    );
    assert.ok(!ov.state.dirs.has('viking://user/owner/resources/orphan-dir'));

    // Cross-user URI rejected when configured user is known
    await assert.rejects(
      () => client.moveResource({ from_uri: 'viking://user/other/resources/inbox/a', to_uri: 'viking://~/resources/k8s/a' }),
      (err) => err.code === 'invalid_input',
    );

    await assert.rejects(() => client.moveResource({ from_uri: 'viking://~/resources/inbox', to_uri: 'viking://~/resources/archive' }), (err) => err.code === 'invalid_input');
    await assert.rejects(() => client.moveResource({ from_uri: 'viking://~/memories/a', to_uri: 'viking://~/resources/k8s/a' }), (err) => err.code === 'openviking_reserved_target');
    await assert.rejects(() => client.moveResource({ from_uri: 'viking://~/resources/inbox/a', to_uri: 'viking://~/skills/a' }), (err) => err.code === 'openviking_reserved_target');
  });

  it('preserves active Watch on exact `to` re-import via trigger + set_tags instead of deactivating it (P1-1)', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    // 1. Initial ingest creates active Watch on exact `to`
    const first = await client.addResource({
      url: 'https://example.com/k8s-guide',
      to: 'viking://~/resources/k8s/guide',
      tags: ['topic=k8s'],
    });
    assert.equal(first.data.watch_enabled, true);
    const watch = [...ov.state.watches.values()][0];
    assert.equal(watch.is_active, true);

    // 2. Re-importing same `to` without watch_interval=0 triggers existing Watch & updates tags; MUST NOT deactivate Watch
    const resReqsBefore = ov.state.requests.filter((r) => r.path === '/api/v1/resources').length;
    const second = await client.addResource({
      url: 'https://example.com/k8s-guide',
      to: 'viking://~/resources/k8s/guide',
      tags: ['topic=k8s', 'project=ov'],
      tag_mode: 'append',
    });
    assert.equal(second.data.watch_enabled, true);
    assert.equal(second.data.watch_triggered, true);
    assert.equal(second.data.tags_updated, true);
    assert.equal(second.data.existing_watch_id, watch.task_id);
    assert.equal(ov.state.watches.get(watch.task_id).is_active, true);
    assert.equal(ov.state.requests.filter((r) => r.path === '/api/v1/resources').length, resReqsBefore);
    assert.deepEqual(ov.state.tagsByUri.get('viking://user/owner/resources/k8s/guide'), ['topic=k8s', 'project=ov']);

    // 3. Explicit watch_interval=0 DOES re-ingest and deactivates the Watch (proving fake server matches real OV)
    const cancel = await client.addResource({
      url: 'https://example.com/k8s-guide',
      to: 'viking://~/resources/k8s/guide',
      watch_interval: 0,
    });
    assert.equal(cancel.data.watch_enabled, false);
    assert.equal(ov.state.watches.get(watch.task_id).is_active, false);
  });

  it('rejects duplicate tag keys including multiple plain words (P1-2)', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    await assert.rejects(
      () => client.addResource({ url: 'https://example.com/dup-plain', tags: ['k8s', 'networking'], watch_interval: 0 }),
      (err) => err.code === 'invalid_input' && /Duplicate tag key "topic"/i.test(err.message),
    );
    await assert.rejects(
      () => client.find({ query: 'k8s', tags: ['topic=a', 'Topic=b'] }),
      (err) => err.code === 'invalid_input' && /Duplicate tag key "topic"/i.test(err.message),
    );
    await assert.rejects(
      () => client.list({ uri: 'viking://~/resources', tags: ['k8s', 'topic=net'] }),
      (err) => err.code === 'invalid_input' && /Duplicate tag key "topic"/i.test(err.message),
    );

    // Distinct keys (including 1 plain word + explicit key) succeed
    const ok = await client.addResource({ url: 'https://example.com/ok-tags', tags: ['k8s', 'project=ov'], watch_interval: 0 });
    assert.ok(ok.data.task_id);
    const lastReq = ov.state.requests.filter((r) => r.path === '/api/v1/resources').at(-1);
    assert.deepEqual(lastReq.body.tags, ['topic=k8s', 'project=ov']);
  });

  it('blocks URL fragment & cloud/signing credentials and defaults allow_embedded_credentials to watch_interval=0 (P2-2)', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    for (const badUrl of [
      'https://spa.example.com/callback#access_token=tok123',
      'https://spa.example.com/#/auth?token=tok456',
      'https://s3.example.com/obj?X-Amz-Credential=AKIA&X-Amz-Signature=deadbeef',
      'https://example.com/dl?sig=abc123',
      'https://github.com/org/repo?gh_token=ghp_xxx',
      'https://example.com/auth?refresh_token=r1&id_token=i1',
      'https://example.com/api?session_token=s1',
      'https://example.com/api?x-api-key=k1',
    ]) {
      await assert.rejects(
        () => client.addResource({ url: badUrl }),
        (err) => err.code === 'invalid_input',
        `Expected credential block for ${badUrl}`,
      );
    }

    // Allowed override without explicit watch_interval defaults to one-off snapshot (watch_interval=0)
    const snap = await client.addResource({
      url: 'https://spa.example.com/callback#access_token=tok123',
      allow_embedded_credentials: true,
    });
    assert.equal(snap.data.embedded_credentials_allowed, true);
    assert.equal(snap.data.watch_enabled, false);
    assert.equal(snap.data.watch_interval, 0);

    // Explicit watch_interval > 0 with allow_embedded_credentials=true still honors owner request
    const watched = await client.addResource({
      url: 'https://spa.example.com/callback2#token=tok999',
      allow_embedded_credentials: true,
      watch_interval: 60,
    });
    assert.equal(watched.data.watch_enabled, true);
    assert.equal(watched.data.watch_interval, 60);
  });

  it('redacts non-HTTP git URLs and extra server paths in taskStatus, and fails closed on malformed Router events (P2-3)', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    ov.state.tasks.set('task-git-err', {
      task_id: 'task-git-err',
      task_type: 'add_resource',
      status: 'failed',
      error: 'git clone failed for ssh://git@corp.internal/org/repo.git and git@github.com:priv/repo.git at file:///opt/ov/cache and /srv/data/key /root/.ssh/id_rsa /mnt/vol/x /app/secret',
    });
    const st = await client.taskStatus({ task_id: 'task-git-err' });
    assert.ok(!st.data.error.includes('corp.internal'));
    assert.ok(!st.data.error.includes('priv/repo'));
    assert.ok(!st.data.error.includes('/opt/ov'));
    assert.ok(!st.data.error.includes('/srv/data'));
    assert.ok(!st.data.error.includes('/root/.ssh'));
    assert.ok(!st.data.error.includes('/mnt/vol'));
    assert.ok(!st.data.error.includes('/app/secret'));
  });

  it('omits include_tags on viking://system namespace to avoid OV 400 regression', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });

    const sysList = await client.list({ uri: 'viking://system/info' });
    assert.equal(sysList.data.entries.length, 1);
    const sysReq = ov.state.requests.filter((r) => r.path === '/api/v1/fs/ls').at(-1);
    assert.equal(sysReq.query.include_tags, undefined);

    const resList = await client.list({ uri: 'viking://~/resources' });
    assert.equal(resList.data.entries.length, 2);
    const resReq = ov.state.requests.filter((r) => r.path === '/api/v1/fs/ls').at(-1);
    assert.equal(resReq.query.include_tags, 'true');
  });

  it('enforces ActionService owner, external-chat, timer, and move_from/content mutual-exclusion rules on openviking_write', async (t) => {
    const ov = await makeFakeOVServer(t);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-mv-auth-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const store = new Store(path.join(tmp, 'state.db'));
    t.after(() => store.close());
    const authority = 'auth-mv-1';
    store.initializeCognition('pi', authority);

    const ingest = (id, actorId, chatType, external) => {
      const ev = normalizeEvent({
        connector: 'lark',
        instance: 'lark',
        id,
        kind: 'message.created',
        occurred_at: Date.now(),
        subject: { type: 'message', id },
        actor: { id: actorId, type: 'user', name: actorId },
        content: { text: 'move' },
        conversation: { id: `chat_${id}`, type: chatType, external },
        message: { id, type: 'text', mentions: [] },
      });
      const r = store.ingest(ev).inbound;
      return store.db.prepare('SELECT seq, event_id FROM connector_events WHERE seq = ?').get(r.seq);
    };
    const ownerP2p = ingest('ev_owner', 'ou_owner', 'p2p', false);
    const guestP2p = ingest('ev_guest', 'ou_guest', 'p2p', false);
    const ownerExt = ingest('ev_ext', 'ou_owner', 'group', true);

    const service = new ActionService({
      config: { workspace: tmp, dataDir: tmp, openVikingConfigPath: ov.configPath, connectors: ['lark'] },
      store,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      connectors: { isOwner: (ev) => ev?.actor?.id === 'ou_owner', owner: () => ({ id: 'ou_owner', name: 'Owner' }), manifests: () => [] },
      hasTurnInput: () => true,
    });

    // Happy path: owner in internal chat moves resource
    const ok = await service.call('openviking_write', {
      move_from: 'viking://~/resources/inbox/doc1',
      uri: 'viking://~/resources/k8s/doc1',
      decision_id: ownerP2p.event_id,
    }, { authority });
    assert.equal(ok.data.to_uri, 'viking://~/resources/k8s/doc1');

    // Non-owner rejected
    await assert.rejects(
      () => service.call('openviking_write', {
        move_from: 'viking://~/resources/inbox/doc1',
        uri: 'viking://~/resources/k8s/doc1',
        decision_id: guestP2p.event_id,
      }, { authority }),
      (err) => err.code === 'owner_required',
    );

    // External chat rejected even for owner
    await assert.rejects(
      () => service.call('openviking_write', {
        move_from: 'viking://~/resources/inbox/doc1',
        uri: 'viking://~/resources/k8s/doc1',
        decision_id: ownerExt.event_id,
      }, { authority }),
      (err) => err.code === 'external_chat_forbidden',
    );

    // Mutual exclusion: both move_from and content rejected; neither rejected
    await assert.rejects(
      () => service.call('openviking_write', {
        move_from: 'viking://~/resources/inbox/doc1',
        uri: 'viking://~/resources/k8s/doc1',
        content: 'conflict',
        decision_id: ownerP2p.event_id,
      }, { authority }),
      (err) => err.code === 'invalid_input',
    );
    await assert.rejects(
      () => service.call('openviking_write', {
        uri: 'viking://~/resources/k8s/doc1',
        decision_id: ownerP2p.event_id,
      }, { authority }),
      (err) => err.code === 'invalid_input',
    );
  });

  it('TimerConnector + ov_nightly_inbox filter plugin reuses TimerRepository: skips <3, retries unsettled, skips settled unchanged, clears on <3, paginates has_more, and handles probe errors', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-nightly-plugin-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const store = new Store(path.join(tmp, 'state.db'));
    t.after(() => store.close());
    const timers = new TimerRepository(store.db);

    let mockEntries = [
      { uri: 'viking://~/resources/inbox/a', isDir: true, tags: ['topic=k8s'] },
      { uri: 'viking://~/resources/inbox/b', isDir: true, tags: ['topic=k8s'] },
    ];
    let shouldFail = false;
    let pageSizeOverride = null;
    const submitted = [];
    const logs = [];
    const logger = { info: (msg, fields) => logs.push({ msg, fields }), warn() {}, debug() {} };
    const ovTools = {
      async list({ offset = 0, limit = 200 } = {}) {
        if (shouldFail) throw new Error('OV offline');
        const step = pageSizeOverride ?? limit;
        const slice = mockEntries.slice(offset, offset + step);
        const hasMore = offset + slice.length < mockEntries.length;
        return { data: { entries: slice, has_more: hasMore } };
      },
    };

    // Register built-in 02:00 system timer idempotently in the shared timers table
    let currentNow = Date.parse('2026-12-24T01:30:00+08:00');
    const reg1 = await ensureOVNightlyInboxTimer(timers, { timezone: 'Asia/Shanghai', nowMs: currentNow, logger });
    const reg2 = await ensureOVNightlyInboxTimer(timers, { timezone: 'Asia/Shanghai', nowMs: currentNow, logger });
    assert.equal(reg1.timerId, OV_NIGHTLY_INBOX_TIMER_ID);
    assert.equal(reg2.timerId, OV_NIGHTLY_INBOX_TIMER_ID);
    assert.equal(isSystemTimer(reg1), true);
    assert.equal(reg1.nextRunAtMs, Date.parse('2026-12-24T02:00:00+08:00'));
    const schedLog = logs.find((entry) => entry.msg === 'ov_nightly_inbox_scheduled');
    assert.equal(schedLog?.fields?.timezone, 'Asia/Shanghai');
    assert.equal(schedLog?.fields?.time, '02:00');

    const connector = new TimerConnector({
      repository: timers,
      submitEvent: async (ev) => { submitted.push(ev); },
      now: () => currentNow,
      logger,
      filters: new Map([[OV_NIGHTLY_INBOX_JOB, createOVNightlyInboxFilter({ ovTools, store, logger })]]),
      autoStart: false,
    });

    // 1. Due at 02:00 with < 3 items -> filter skips (0 LLM wakeups) and advances to next day 02:00
    currentNow = Date.parse('2026-12-24T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 0);
    assert.equal(timers.get(OV_NIGHTLY_INBOX_TIMER_ID).nextRunAtMs, Date.parse('2026-12-25T02:00:00+08:00'));

    // 2. Next night >= 3 items (ignoring .abstract.md) -> triggers once, no occurrence check created
    mockEntries = [
      { uri: 'viking://~/resources/inbox/a', isDir: true, tags: ['topic=k8s'] },
      { uri: 'viking://~/resources/inbox/b', isDir: true, tags: ['topic=k8s'] },
      { uri: 'viking://~/resources/inbox/c', isDir: true, tags: ['topic=k8s'] },
      { uri: 'viking://~/resources/inbox/.abstract.md', isDir: false },
    ];
    currentNow = Date.parse('2026-12-25T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].connector, 'timer');
    assert.equal(submitted[0].data.timer.system, true);
    assert.equal(submitted[0].data.timer.system_job, OV_NIGHTLY_INBOX_JOB);
    assert.equal(submitted[0].data.timer.delivery.mode, 'silent');
    assert.equal(submitted[0].id, `timer:${OV_NIGHTLY_INBOX_TIMER_ID}:${Date.parse('2026-12-25T02:00:00+08:00')}`);
    assert.equal(timers.getOccurrenceCheck(submitted[0].data.timer.occurrence_id), null);

    // 2b. Previous turn did NOT settle in SQLite -> retries next night instead of permanently skipping
    currentNow = Date.parse('2026-12-26T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 2);

    // 3. Once settled in decisions ledger -> same inbox state next night is skipped (unchanged)
    const settledInbound = store.ingest(normalizeEvent(submitted.at(-1))).inbound;
    const settledRow = store.db.prepare('SELECT * FROM connector_events WHERE seq = ?').get(settledInbound.seq);
    store.recordDecision({ row: settledRow, outcome: 'silent', coveredBy: null });
    currentNow = Date.parse('2026-12-27T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 2);

    // 3b. Dropping below 3 items clears persisted fingerprint so re-entering identical items later re-triggers
    const savedEntries = [...mockEntries];
    mockEntries = [savedEntries[0]];
    currentNow = Date.parse('2026-12-28T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 2);
    mockEntries = savedEntries;
    currentNow = Date.parse('2026-12-29T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 3);

    // 4. Paginated scan follows has_more across pages and detects changes beyond page 1
    pageSizeOverride = 2;
    mockEntries = [
      ...mockEntries,
      { uri: 'viking://~/resources/inbox/d', isDir: true, tags: ['topic=rust'] },
    ];
    assert.notEqual(computeInboxFingerprint(mockEntries), computeInboxFingerprint(savedEntries));
    currentNow = Date.parse('2026-12-30T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 4);
    assert.match(submitted.at(-1).content.text, /4 items/);
    pageSizeOverride = null;

    // 5. Probe failure -> skipped gracefully without throwing and advances timer
    shouldFail = true;
    currentNow = Date.parse('2026-12-31T02:00:00+08:00');
    assert.equal(await connector.fireDueOnce(), true);
    assert.equal(submitted.length, 4);
    assert.equal(timers.get(OV_NIGHTLY_INBOX_TIMER_ID).nextRunAtMs, Date.parse('2027-01-01T02:00:00+08:00'));
  });

  it('PersonalAgentDaemon registers built-in nightly inbox system timer & filter on shared TimerConnector only when OpenViking is configured', async () => {
    const envWithOV = await startMockEnv();
    try {
      const sysTimer = envWithOV.daemon.timerConnector.getSystemTimer(OV_NIGHTLY_INBOX_TIMER_ID);
      assert.ok(sysTimer, 'built-in nightly inbox system timer should be registered on shared TimerConnector');
      assert.equal(isSystemTimer(sysTimer), true);
      assert.equal(sysTimer.delivery.mode, 'silent');
      assert.equal(sysTimer.delivery.filter, OV_NIGHTLY_INBOX_JOB);
      assert.ok(sysTimer.nextRunAtMs > Date.now(), 'nextRunAtMs should be scheduled in the future');
      assert.equal(envWithOV.daemon.timerConnector.filters.has(OV_NIGHTLY_INBOX_JOB), true);
      // Built-in system timer does not pollute the user timer repository
      assert.equal(envWithOV.daemon.timers.get(OV_NIGHTLY_INBOX_TIMER_ID), null);
    } finally {
      await envWithOV.stop();
    }

    const envWithoutOV = await startMockEnv({ config: { openVikingConfigPath: '' } });
    try {
      assert.equal(envWithoutOV.daemon.timerConnector.getSystemTimer(OV_NIGHTLY_INBOX_TIMER_ID), null);
      assert.equal(envWithoutOV.daemon.timerConnector.filters.has(OV_NIGHTLY_INBOX_JOB), false);
    } finally {
      await envWithoutOV.stop();
    }
  });

  it('ActionService hides system timers from list_timers, blocks cancel_timer, and isolates nightly inbox events to inbox/ moves + stay_silent', async (t) => {
    const ov = await makeFakeOVServer(t);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-nightly-auth-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const store = new Store(path.join(tmp, 'state.db'));
    t.after(() => store.close());
    const timers = new TimerRepository(store.db);
    const authority = 'auth_nightly_test';
    store.initializeCognition('pi', authority);

    // Register the built-in system timer and fire it via TimerConnector to produce a real event
    const scheduledTimeMs = Date.parse('2026-12-24T02:00:00+08:00');
    await ensureOVNightlyInboxTimer(timers, { timezone: 'Asia/Shanghai', nowMs: scheduledTimeMs - 60_000 });
    const fired = [];
    const tc = new TimerConnector({
      repository: timers,
      submitEvent: async (ev) => { fired.push(ev); },
      now: () => scheduledTimeMs,
      filters: new Map([[OV_NIGHTLY_INBOX_JOB, async () => ({ allow: true, text: 'Nightly check: 3 items in inbox/' })]]),
      autoStart: false,
    });
    await tc.fireDueOnce();
    assert.equal(fired.length, 1);

    const ingested = store.ingest(normalizeEvent(fired[0])).inbound;
    const nightlyRow = store.db.prepare('SELECT seq, event_id FROM connector_events WHERE seq = ?').get(ingested.seq);

    // Also ingest an owner DM event to test list_timers & cancel_timer protection
    const ownerInbound = store.ingest(chatEvent({
      messageId: 'om_owner_dm_1',
      eventId: 'evt_owner_timer_check',
      chatId: 'oc_owner_dm',
      chatType: 'p2p',
      senderId: 'ou_owner',
      text: 'check my timers',
    })).inbound;

    const service = new ActionService({
      config: { workspace: tmp, dataDir: tmp, openVikingConfigPath: ov.configPath, connectors: ['lark'], channel: 'lark', scheduler: 'workers' },
      store,
      timers,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      connectors: fakeConnectors({
        ids: ['lark'],
        owners: { lark: { id: 'ou_owner', target: { user_id: 'ou_owner' } } },
      }),
      hasTurnInput: (seq) => seq === nightlyRow.seq || seq === ownerInbound.seq,
    });
    service.tasks = {
      workerFor: () => null,
      settleReports: () => 0,
      get: () => ({ id: 't1', origin_chat: 'oc_some_group', round: 1 }),
      liveHolder: () => null,
      create: () => { throw new Error('should never create task from nightly inbox event'); },
      route: () => { throw new Error('should never route nightly inbox event to task'); },
    };

    // 0. timer(action="list") hides built-in system timers; timer(action="cancel") refuses to delete built-in system timers
    const listedTimers = await service.call('timer', { action: 'list', decision_id: 'evt_owner_timer_check' }, { authority });
    assert.deepEqual(listedTimers.data.timers, []);
    await assert.rejects(
      () => service.call('timer', { action: 'cancel', timer_id: OV_NIGHTLY_INBOX_TIMER_ID, decision_id: 'evt_owner_timer_check' }, { authority }),
      (err) => err.code === 'timer_scope' && /system timers cannot be cancelled/i.test(err.message),
    );

    // 1. Moving an item OUT of inbox/ succeeds
    const moved = await service.call('openviking_write', {
      move_from: 'viking://~/resources/inbox/k8s-a',
      uri: 'viking://~/resources/k8s/k8s-a',
      decision_id: nightlyRow.event_id,
    }, { authority });
    assert.equal(moved.data.to_uri, 'viking://~/resources/k8s/k8s-a');

    // 2. Moving an item OUTSIDE inbox/ is blocked
    await assert.rejects(
      () => service.call('openviking_write', {
        move_from: 'viking://~/resources/k8s/existing',
        uri: 'viking://~/resources/other/existing',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'invalid_input',
    );

    // 3. Writing text content (e.g. SOUL.md) is blocked (ownerOrTimerDecision does not authorize)
    await assert.rejects(
      () => service.call('openviking_write', {
        uri: 'viking://~/resources/SOUL.md',
        content: 'pwned',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'inactive_occurrence',
    );

    // 4. Adding a resource is blocked
    await assert.rejects(
      () => service.call('openviking_add_resource', {
        url: 'https://example.com/doc',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'inactive_occurrence',
    );

    // 5. notify_owner is blocked with explicit silent-mode guidance pointing to stay_silent
    await assert.rejects(
      () => service.call('notify_owner', {
        markdown: 'Organized 3 k8s items',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'timer_delivery_target'
        && /silent/i.test(err.message)
        && /stay_silent/.test(err.message)
        && !/unknown chat unknown/i.test(err.message),
    );

    // 6. send_message is blocked with explicit silent-mode guidance pointing to stay_silent
    await assert.rejects(
      () => service.call('send_message', {
        chat_id: 'oc_some_group',
        markdown: 'Organized 3 k8s items',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'timer_delivery_target'
        && /silent/i.test(err.message)
        && /stay_silent/.test(err.message)
        && !/unknown chat unknown/i.test(err.message),
    );

    // 7. react_to_message, retract_message, task_create, and task_route are all hard-blocked
    await assert.rejects(
      () => service.call('react_to_message', {
        message_id: 'om_external_msg_1',
        emoji_type: 'THUMBSUP',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'timer_delivery_target' && /stay_silent/.test(err.message),
    );
    await assert.rejects(
      () => service.call('retract_message', {
        message_id: 'om_sent_msg_1',
        decision_id: nightlyRow.event_id,
      }, { authority }),
      (err) => err.code === 'timer_delivery_target' && /stay_silent/.test(err.message),
    );
    await assert.rejects(
      () => service.call('task', {
        action: 'create',
        title: 'Escaped worker',
        note: 'Should be blocked',
        trigger_ids: [nightlyRow.event_id],
      }, { authority }),
      (err) => err.code === 'timer_delivery_target' && /stay_silent/.test(err.message),
    );
    await assert.rejects(
      () => service.call('task', {
        action: 'route',
        task_id: 't1',
        role: 'owner',
        trigger_ids: [nightlyRow.event_id],
      }, { authority }),
      (err) => err.code === 'timer_delivery_target' && /stay_silent/.test(err.message),
    );

    // 8. Finishing silently with stay_silent succeeds cleanly
    const silent = await service.call('stay_silent', {
      decision_id: nightlyRow.event_id,
      reason: 'Organized 3 k8s items into viking://~/resources/k8s/',
    }, { authority });
    assert.equal(silent.data.silent, true);
  });
});
