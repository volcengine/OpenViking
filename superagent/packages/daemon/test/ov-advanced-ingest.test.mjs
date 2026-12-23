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
import { executeOVCommand, executeOVTasksCommand, executeWatchCommand } from '../src/ov-commands.mjs';
import { parseCommand } from '../src/commands.mjs';
import { createConsoleRouter, CONSOLE_ROUTER_HEADER, CONSOLE_ROUTER_TOKEN } from '../src/console-router.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { Store } from '../src/store.mjs';

function makeFakeOVServer(t) {
  const state = {
    requests: [],
    tasks: new Map(),
    watches: new Map(),
    dirs: new Set(['viking://user/owner/resources/inbox']),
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
          task_type: 'resource_ingest',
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
        let items = [...state.tasks.values()];
        if (statusFilter) items = items.filter((item) => item.status === statusFilter);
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
        const reqTags = url.searchParams.getAll('tags');
        const allEntries = [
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
      return send(404, { status: 'error', error: { code: 'NOT_FOUND', message: 'unknown route' } });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-adv-'));
      const configPath = path.join(dir, 'ov.conf');
      fs.writeFileSync(configPath, JSON.stringify({ url: `http://127.0.0.1:${server.address().port}` }));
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
    // Re-importing same source skips creating duplicate watch
    const second = await client.addResource({ url: 'https://example.com/dup', to: 'viking://~/resources/dup' });
    assert.equal(second.data.watch_enabled, false);
    assert.equal(ov.state.watches.size, 1);

    // Fill up to OV_MAX_WATCHES_PER_INSTANCE
    for (let i = 2; i <= OV_MAX_WATCHES_PER_INSTANCE; i++) {
      ov.state.watches.set(`w-${i}`, { task_id: `w-${i}`, path: `https://example.com/${i}`, to_uri: `viking://user/owner/resources/r${i}`, watch_interval: 1440, is_active: true });
    }
    // Default auto-watch degrades gracefully without blocking ordinary ingest
    const autoDegraded = await client.addResource({ url: 'https://example.com/overflow-auto' });
    assert.equal(autoDegraded.data.watch_enabled, false);
    assert.equal(autoDegraded.data.watch_limit_degraded, true);
    // Explicit watch_interval still enforces the Watch quota cap
    await assert.rejects(
      () => client.addResource({ url: 'https://example.com/overflow', watch_interval: 1440 }),
      (err) => err.code === 'openviking_limit_exceeded',
    );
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

  it('supports /watch and /ov-tasks owner private-chat commands and blocks groups/non-owners', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });
    await client.addResource({ url: 'https://example.com/doc', to: 'viking://~/resources/doc' });
    const watchId = [...ov.state.watches.keys()][0];
    const taskId = [...ov.state.tasks.keys()][0];

    const ownerP2P = { chatType: 'p2p', senderType: 'user', senderId: 'ou_owner' };
    const groupEvent = { chatType: 'group', senderType: 'user', senderId: 'ou_owner' };
    const nonOwnerP2P = { chatType: 'p2p', senderType: 'user', senderId: 'ou_other' };
    const connectors = { isOwner: (e) => e.senderId === 'ou_owner' };

    assert.equal((await executeWatchCommand({ arg: 'list' }, { event: groupEvent, connectors, ovTools: client })).ok, false);
    assert.equal((await executeWatchCommand({ arg: 'list' }, { event: nonOwnerP2P, connectors, ovTools: client })).ok, false);
    assert.equal((await executeOVTasksCommand({ arg: 'list' }, { event: nonOwnerP2P, connectors, ovTools: client })).ok, false);

    // Watch lifecycle: list -> pause -> resume -> interval -> trigger -> delete
    assert.match((await executeWatchCommand({ arg: 'list' }, { event: ownerP2P, connectors, ovTools: client })).text, new RegExp(watchId));
    assert.equal((await executeWatchCommand({ arg: `pause ${watchId}` }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal(ov.state.watches.get(watchId).is_active, false);
    assert.equal((await executeWatchCommand({ arg: `resume ${watchId}` }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal(ov.state.watches.get(watchId).is_active, true);
    assert.equal((await executeWatchCommand({ arg: `interval ${watchId} 120` }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal(ov.state.watches.get(watchId).watch_interval, 120);
    assert.equal((await executeWatchCommand({ arg: `trigger ${watchId}` }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal(ov.state.watches.get(watchId).last_status, 'completed');
    assert.equal((await executeWatchCommand({ arg: `delete ${watchId}` }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal(ov.state.watches.size, 0);

    // OV tasks lifecycle: list -> show -> cancel
    assert.match((await executeOVTasksCommand({ arg: 'list' }, { event: ownerP2P, connectors, ovTools: client })).text, new RegExp(taskId));
    assert.match((await executeOVTasksCommand({ arg: `show ${taskId}` }, { event: ownerP2P, connectors, ovTools: client })).text, /completed/);
    assert.equal((await executeOVTasksCommand({ arg: `cancel ${taskId}` }, { event: ownerP2P, connectors, ovTools: client })).ok, true);
    assert.equal(ov.state.tasks.get(taskId).status, 'cancelled');
  });

  it('exposes Console Router routes for OV watches and tasks', async (t) => {
    const ov = await makeFakeOVServer(t);
    const client = new OVToolClient({ configPath: ov.configPath });
    await client.addResource({ url: 'https://example.com/c1', to: 'viking://~/resources/c1' });
    const watchId = [...ov.state.watches.keys()][0];
    const taskId = [...ov.state.tasks.keys()][0];

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-console-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const handle = createConsoleRouter({
      config: { dataDir, scheduler: 'workers' },
      runtime: { snapshot: async () => ({ runtime: 'agy', revision: 1, models: [] }) },
      available: () => ({}),
      ready: () => true,
      record: () => {},
      logger: { warn: () => {} },
      ovTools: client,
    });
    const token = fs.readFileSync(path.join(dataDir, CONSOLE_ROUTER_TOKEN), 'utf8').trim();
    const call = async (method, urlPath, bodyObj) => {
      const payload = bodyObj ? JSON.stringify(bodyObj) : '';
      const req = {
        method,
        headers: { [CONSOLE_ROUTER_HEADER]: token, ...(bodyObj ? { 'content-type': 'application/json' } : {}) },
        socket: { remoteAddress: '127.0.0.1' },
        async *[Symbol.asyncIterator]() { if (payload) yield Buffer.from(payload); },
      };
      return handle(req, new URL(`http://127.0.0.1${urlPath}`));
    };

    const listW = await call('GET', '/api/console/ov/watches');
    assert.equal(listW.status, 200);
    assert.equal(listW.body.tasks.length, 1);

    const pauseW = await call('PATCH', `/api/console/ov/watches/${watchId}`, { is_active: false });
    assert.equal(pauseW.status, 200);
    assert.equal(pauseW.body.watch.is_active, false);

    const trigW = await call('POST', `/api/console/ov/watches/${watchId}/trigger`);
    assert.equal(trigW.status, 200);

    const delW = await call('DELETE', `/api/console/ov/watches/${watchId}`);
    assert.equal(delW.status, 200);

    const listT = await call('GET', '/api/console/ov/tasks');
    assert.equal(listT.status, 200);
    assert.equal(listT.body.tasks.length, 1);

    const cancelT = await call('POST', `/api/console/ov/tasks/${taskId}/cancel`);
    assert.equal(cancelT.status, 200);
    assert.equal(cancelT.body.status, 'cancelled');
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
    await assert.rejects(
      () => client.addResource({ url: 'https://example.com/new-explicit', watch_interval: 60 }),
      (err) => err.code === 'openviking_limit_exceeded',
    );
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
    ov.state.tasks.set('t-run', { task_id: 't-run', status: 'running', task_type: 'resource_ingest', resource_id: 'viking://user/owner/resources/inbox/new-doc' });
    ov.state.tasks.set('t-fail', { task_id: 't-fail', status: 'failed', task_type: 'resource_ingest', resource_id: 'viking://user/owner/resources/inbox/bad', error: 'timeout https://secret.internal/x' });

    const ownerEvent = { chatType: 'p2p', senderType: 'user', senderId: 'ou_owner' };
    const connectors = { isOwner: () => true };

    const resView = await executeOVCommand({ name: 'ov', arg: 'resources' }, { event: ownerEvent, connectors, ovTools: client });
    assert.equal(resView.ok, true);
    assert.ok(resView.text.includes('k8s/ [tags: topic=k8s, team=infra] [Watch: 运行中 1440m]'));
    assert.ok(resView.text.includes('pending-dir/ [L0/L1未就绪]'));
    assert.ok(resView.text.includes('正在排队/处理中（1 条）'));
    assert.ok(resView.text.includes('近期失败（1 条）'));
    assert.ok(!resView.text.includes('secret.internal'));

    const watchView = await executeOVCommand({ name: 'ov', arg: 'watch list' }, { event: ownerEvent, connectors, ovTools: client });
    assert.equal(watchView.ok, true);
    assert.ok(watchView.text.includes('w1'));

    const tasksView = await executeOVCommand({ name: 'ov', arg: 'tasks list' }, { event: ownerEvent, connectors, ovTools: client });
    assert.equal(tasksView.ok, true);
    assert.ok(tasksView.text.includes('t-run'));

    // ConsoleRouter lazy ovTools getter (P2 #9) and invalid percent-encoding -> 400 (P2 #10)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-console-lazy-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let lazyClient = null;
    const handle = createConsoleRouter({
      config: { dataDir: dir },
      runtime: { snapshot: async () => ({ runtime: 'agy', model: 'm', revision: 1 }) },
      available: () => ({}),
      ready: () => true,
      record: () => {},
      logger: { warn() {}, info() {} },
      ovTools: () => lazyClient,
    });
    const token = fs.readFileSync(path.join(dir, CONSOLE_ROUTER_TOKEN), 'utf8').trim();
    const call = (method, urlPath) => handle(
      { method, headers: { [CONSOLE_ROUTER_HEADER]: token }, socket: { remoteAddress: '127.0.0.1' }, async *[Symbol.asyncIterator]() {} },
      new URL(`http://127.0.0.1${urlPath}`),
    );
    assert.equal((await call('GET', '/api/console/ov/watches')).status, 409);
    lazyClient = client;
    assert.equal((await call('GET', '/api/console/ov/watches')).status, 200);
    const badEncode = await call('POST', '/api/console/ov/watches/%ZZ/trigger');
    assert.equal(badEncode.status, 400);
    assert.equal(badEncode.body.error, 'invalid_input');
  });
});
