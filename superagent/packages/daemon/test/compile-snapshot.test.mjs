// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  OVCompileSnapshotClient,
  assertDocumentSourceUri,
  assertDocumentTargetUri,
  assertMemoryUri,
  assertSnapshotUri,
  ovHelpText,
  parseOvCommandArgs,
  resolveCompileTargets,
} from '../src/ov-compile-snapshot.mjs';
import { executeCommand, parseCommand } from '../src/commands.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { createMcpHandler } from '../src/actions/mcp.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';

function makeTempOVConfig(url) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cs-'));
  const file = path.join(dir, 'ov.conf');
  fs.writeFileSync(file, JSON.stringify({ url, api_key: 'secret-test-key-12345', user: 'owner' }));
  return { dir, file };
}

async function startMockOV(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    if (raw) {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const entry = { method: req.method, path: url.pathname, search: url.searchParams, body };
    requests.push(entry);
    const out = await handler(entry);
    const status = out?.status ?? 200;
    const payload = out?.payload ?? (status < 400
      ? { status: 'ok', result: out?.result ?? {} }
      : { status: 'error', error: out?.error ?? { code: 'ERROR', message: 'failed' } });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    requests,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

describe('read-only /ov memory slash command (compile/snapshot removed)', () => {
  it('registers /ov without /compile or /snapshot and preserves existing unambiguous prefixes', () => {
    assert.deepEqual(parseCommand('/ov memory'), { name: 'ov', arg: 'memory' });
    assert.deepEqual(parseCommand('/o mem'), { name: 'ov', arg: 'mem' });
    // /compile and /snapshot slash commands are removed (NL-only via openviking_memory_admin):
    assert.equal(parseCommand('/compile').name, null);
    assert.deepEqual(parseCommand('/compile').matches, []);
    assert.equal(parseCommand('/snapshot').name, null);
    assert.deepEqual(parseCommand('/snapshot').matches, []);
    // Existing prefixes remain unchanged and unambiguous:
    assert.deepEqual(parseCommand('/st'), { name: 'status', arg: '' });
    assert.deepEqual(parseCommand('/sk'), { name: 'skills', arg: '' });
    assert.deepEqual(parseCommand('/h'), { name: 'help', arg: '' });
    assert.deepEqual(parseCommand('/n'), { name: 'new', arg: '' });
    assert.deepEqual(parseCommand('/m gpt-5'), { name: 'model', arg: 'gpt-5' });
    assert.deepEqual(parseCommand('/r codex'), { name: 'runtime', arg: 'codex' });
    assert.deepEqual(parseCommand('/e high'), { name: 'effort', arg: 'high' });
    assert.deepEqual(parseCommand('/p'), { name: 'primary', arg: '' });
    assert.deepEqual(parseCommand('/w'), { name: 'worker', arg: '' });
  });

  it('blocks /ov in group publicView', async () => {
    const fakeRuntime = { async snapshot() { return { runtime: 'codex', session: {}, capabilities: {} }; } };
    const ovRes = await executeCommand({ name: 'ov', arg: 'memory' }, fakeRuntime, { publicView: true });
    assert.equal(ovRes.ok, false);
    assert.match(ovRes.text, /群里只能用/);
  });

  it('parses /ov read-only arguments and rejects write/unknown subcommands', () => {
    assert.deepEqual(parseOvCommandArgs(''), { subcommand: 'help' });
    assert.deepEqual(parseOvCommandArgs('help'), { subcommand: 'help' });
    assert.deepEqual(parseOvCommandArgs('memory'), { subcommand: 'memory', category: null });
    assert.deepEqual(parseOvCommandArgs('mem'), { subcommand: 'memory', category: null });
    assert.deepEqual(parseOvCommandArgs('memory entities'), { subcommand: 'memory', category: 'entities' });
    assert.deepEqual(parseOvCommandArgs('memory preferences'), { subcommand: 'memory', category: 'preferences' });
    assert.throws(() => parseOvCommandArgs('compile'), /未知子命令/);
    assert.throws(() => parseOvCommandArgs('snapshot'), /未知子命令/);
    assert.throws(() => parseOvCommandArgs('memory invalid_dir'), /不支持的记忆子目录/);
    assert.match(ovHelpText(), /\/ov memory/);
    assert.match(ovHelpText(), /自然语言/);
  });

  it('inspects profile.md single file + memories/ directory tree + recent snapshots strictly read-only', async () => {
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/fs/stat') {
        const uri = req.search.get('uri') || '';
        if (uri === 'viking://~/memories/profile.md') {
          return { result: { uri, isDir: false } };
        }
        return { status: 404, error: { code: 'NOT_FOUND', message: 'missing' } };
      }
      if (req.path === '/api/v1/fs/tree') {
        assert.equal(req.search.get('level_limit'), '16');
        assert.equal(req.search.get('include_abstract'), 'false');
        assert.equal(req.search.get('output'), 'original');
        const uri = req.search.get('uri') || '';
        if (uri.endsWith('/entities')) {
          return {
            result: [
              { uri: 'viking://~/memories/entities/.abstract.md', isDir: false },
              { uri: 'viking://~/memories/entities/项目/atlas.md', isDir: false },
            ],
          };
        }
        if (uri.endsWith('/events')) {
          return { result: [{ uri: 'viking://~/memories/events/2026/12/23/e1.md', isDir: false }] };
        }
        if (uri.endsWith('/preferences')) {
          return { result: [{ uri: 'viking://~/memories/preferences/owner/style.md', isDir: false }] };
        }
        return { result: [] };
      }
      if (req.path === '/api/v1/snapshot/log') {
        return {
          result: [
            { oid: 'aaaa1111222233334444', message: 'Pre-compile backup', committer: { time_seconds: 1798012800 } },
          ],
        };
      }
      throw new Error(`unexpected write or unknown call: ${req.method} ${req.path}`);
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });
      const res = await client.inspectMemoryDirectory();
      assert.equal(res.data.total_files, 4);
      assert.deepEqual(res.data.categories.map((c) => [c.name, c.kind, c.count]), [
        ['profile', 'file', 1],
        ['entities', 'dir', 1],
        ['events', 'dir', 1],
        ['preferences', 'dir', 1],
      ]);
      assert.equal(res.data.snapshots.length, 1);
      assert.match(res.text, /profile\.md（单文件，已存在）/);
      assert.match(res.text, /项目\/atlas\.md/);
      assert.match(res.text, /2026\/12\/23\/e1\.md/);
      assert.match(res.text, /owner\/style\.md/);
      assert.match(res.text, /aaaa111122/);
      assert.match(res.text, /2026-12-23 08:00:00Z/);
      assert.doesNotMatch(res.text, /\.abstract\.md/);
      assert.equal(ov.requests.some((r) => r.method !== 'GET'), false);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('memory scope & URI security boundaries', () => {
  it('excludes preferences/ by default, expands bare memories root to directory types, and rejects profile compile', () => {
    const def = resolveCompileTargets({});
    assert.deepEqual(def.targets, [
      'viking://~/memories/entities',
      'viking://~/memories/events',
    ]);
    assert.equal(def.includesPreferences, false);

    const root = resolveCompileTargets({ target: 'viking://~/memories' });
    assert.deepEqual(root.targets, [
      'viking://~/memories/entities',
      'viking://~/memories/events',
    ]);
    assert.equal(root.includesPreferences, false);

    const explicitPref = resolveCompileTargets({ scope: 'preferences' });
    assert.deepEqual(explicitPref.targets, ['viking://~/memories/preferences']);
    assert.equal(explicitPref.includesPreferences, true);

    assert.throws(() => resolveCompileTargets({ scope: 'profile' }), /单文件/);
    assert.throws(() => resolveCompileTargets({ target: 'viking://~/memories/profile' }), /单文件/);
    assert.throws(() => resolveCompileTargets({ target: 'viking://~/memories/profile.md' }), /单文件/);
  });

  it('hard-rejects URIs outside own namespace and reserved document sources', () => {
    assert.throws(() => assertMemoryUri('viking://~/SOUL.md'), /必须位于当前实例的记忆目录/);
    assert.throws(() => assertMemoryUri('viking://resources/docs'), /必须位于当前实例的记忆目录/);
    assert.throws(() => assertMemoryUri('viking://~/memories/../SOUL.md'), /Not a plain viking/);
    assert.throws(() => resolveCompileTargets({ target: 'viking://~/skills/foo' }), /必须位于当前实例的记忆目录/);

    // P3#8 + P1#5: tighten viking://user/<other>/... and block bare viking://~/resources on snapshot
    assert.throws(() => assertMemoryUri('viking://user/other/memories/events', 'target', { allowedUser: 'owner' }), /必须位于当前实例的记忆目录/);
    assert.equal(assertMemoryUri('viking://user/owner/memories/events', 'target', { allowedUser: 'owner' }).uri, 'viking://user/owner/memories/events');
    assert.throws(() => assertSnapshotUri('viking://user/other/memories', 'target', { allowedUser: 'owner' }), /必须位于当前实例的记忆目录/);
    assert.throws(() => assertSnapshotUri('viking://~/resources', 'target', { allowedUser: 'owner' }), /非保留的私有资源子目录/);
    assert.throws(() => assertSnapshotUri('viking://~/resources/superagent', 'target', { allowedUser: 'owner' }), /非保留的私有资源子目录/);
    assert.equal(assertSnapshotUri('viking://~/resources/wiki', 'target', { allowedUser: 'owner' }).uri, 'viking://~/resources/wiki');
    assert.throws(() => assertDocumentTargetUri('viking://user/other/resources/wiki', 'target', { allowedUser: 'owner' }), /私有资源目录/);

    // Document compile target must stay in private non-reserved resources:
    assert.equal(assertDocumentTargetUri('viking://~/resources/wiki').uri, 'viking://~/resources/wiki');
    assert.throws(() => assertDocumentTargetUri('viking://~/memories/events'), /私有资源目录/);
    assert.throws(() => assertDocumentTargetUri('viking://~/resources/superagent'), /私有资源目录/);
    assert.throws(() => assertDocumentTargetUri('viking://~/resources/emails'), /私有资源目录/);
    assert.throws(() => assertDocumentTargetUri('viking://resources/shared'), /私有资源目录/);

    // P2#5: Document compile `from` source boundary validation
    assert.equal(assertDocumentSourceUri('viking://~/resources/inbox', 'from', { allowedUser: 'owner' }).uri, 'viking://~/resources/inbox');
    assert.equal(assertDocumentSourceUri('viking://resources/shared-docs', 'from', { allowedUser: 'owner' }).uri, 'viking://resources/shared-docs');
    assert.throws(() => assertDocumentSourceUri('viking://~/resources/superagent', 'from', { allowedUser: 'owner' }), /不能指向系统保留目录/);
    assert.throws(() => assertDocumentSourceUri('viking://~/resources/emails', 'from', { allowedUser: 'owner' }), /不能指向系统保留目录/);
    assert.throws(() => assertDocumentSourceUri('viking://~/memories/preferences', 'from', { allowedUser: 'owner' }), /不能指向系统保留目录/);
    assert.throws(() => assertDocumentSourceUri('viking://~/sessions/s1', 'from', { allowedUser: 'owner' }), /不能指向系统保留目录/);
    assert.throws(() => assertDocumentSourceUri('viking://~/SOUL.md', 'from', { allowedUser: 'owner' }), /不能指向系统保留目录/);
    assert.throws(() => assertDocumentSourceUri('viking://~/resources', 'from', { allowedUser: 'owner' }), /不能指向系统保留目录/);
    assert.throws(() => assertDocumentSourceUri('viking://user/other/resources/docs', 'from', { allowedUser: 'owner' }), /必须位于当前实例的非保留资源目录/);
  });
});

describe('OVCompileSnapshotClient guardrails', () => {
  it('skips compile cleanly when all target directories are empty', async () => {
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/fs/tree') {
        return { result: [{ uri: 'viking://~/memories/events/.abstract.md', isDir: false }] };
      }
      throw new Error(`unexpected call ${req.method} ${req.path}`);
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });
      const res = await client.compileMemory();
      assert.equal(res.data.skipped, true);
      assert.equal(res.data.reason, 'empty');
      assert.match(res.text, /为空，无需整理/);
      assert.equal(ov.requests.some((r) => r.path === '/api/v1/compile'), false);
      assert.equal(ov.requests.some((r) => r.path === '/api/v1/snapshot/commit'), false);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('aborts fail-closed when pre-compile snapshot fails (zero compile calls)', async () => {
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/fs/tree' && req.search.get('uri')?.endsWith('/events')) {
        return { result: [{ uri: 'viking://~/memories/events/e1.md', isDir: false }] };
      }
      if (req.path === '/api/v1/fs/tree') return { status: 404, error: { code: 'NOT_FOUND', message: 'not found' } };
      if (req.path === '/api/v1/snapshot/commit') {
        return { status: 500, error: { code: 'INTERNAL', message: 'disk full' } };
      }
      throw new Error(`should not reach ${req.path}`);
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });
      await assert.rejects(() => client.compileMemory(), /前置快照创建失败，已中止记忆整理/);
      assert.equal(ov.requests.some((r) => r.path === '/api/v1/compile'), false);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('translates HTTP 409 AGFS path lock to a friendly retry hint without leaking raw 409', async () => {
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/fs/tree' && req.search.get('uri')?.endsWith('/entities')) {
        return { result: [{ uri: 'viking://~/memories/entities/p1.md', isDir: false }] };
      }
      if (req.path === '/api/v1/fs/tree') return { result: [] };
      if (req.path === '/api/v1/snapshot/commit') {
        return { status: 409, error: { code: 'RESOURCE_BUSY', message: 'pathlock held by session_commit' } };
      }
      return { result: {} };
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });
      await assert.rejects(() => client.compileMemory(), (err) => {
        assert.equal(err.code, 'openviking_busy');
        assert.match(err.message, /记忆库正在同步中，请稍后重试/);
        assert.doesNotMatch(err.message, /409|secret-test-key/);
        return true;
      });
      assert.equal(ov.requests.some((r) => r.path === '/api/v1/compile'), false);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reuses noop pre-compile baseline, compiles only non-empty non-preference dirs, and takes post-snapshot', async () => {
    let commitCount = 0;
    const compiledTargets = [];
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/fs/tree') {
        const uri = req.search.get('uri') || '';
        if (uri.endsWith('/entities')) return { result: [{ uri: `${uri}/proj.md`, isDir: false }] };
        if (uri.endsWith('/events')) return { result: [{ uri: `${uri}/ev1.md`, isDir: false }] };
        return { status: 404, error: { code: 'NOT_FOUND', message: 'missing' } };
      }
      if (req.path === '/api/v1/snapshot/commit') {
        commitCount += 1;
        if (commitCount === 1) {
          return { result: { result: 'noop', commit_oid: '1111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } };
        }
        return { result: { result: 'created', commit_oid: '2222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', changed: ['memories/events/ev1.md'] } };
      }
      if (req.path === '/api/v1/compile') {
        assert.equal(req.body.skill, 'memory');
        assert.equal(req.body.from, undefined);
        compiledTargets.push(req.body.to);
        return { status: 202, result: { task_id: `cmp_${compiledTargets.length}`, status: 'pending' } };
      }
      if (req.path.startsWith('/api/v1/tasks/')) {
        return {
          result: {
            task_id: req.path.split('/').pop(),
            status: 'completed',
            result: { total_adds: 0, total_updates: 1, total_deletes: 1, errors: [] },
          },
        };
      }
      return { result: {} };
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });
      const res = await client.compileMemory({ instruction: '合并重复项' });
      assert.deepEqual(compiledTargets, [
        'viking://~/memories/entities',
        'viking://~/memories/events',
      ]);
      assert.equal(res.data.compiled, true);
      assert.equal(res.data.excludes_preferences, true);
      assert.equal(res.data.pre_noop, true);
      assert.equal(res.data.pre_oid, '1111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      assert.equal(res.data.post_oid, '2222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      assert.equal(res.data.total_updates, 2);
      assert.equal(res.data.total_deletes, 2);
      assert.match(res.text, /已排除 preferences/);
      assert.match(res.text, /1111111111/);
      assert.doesNotMatch(res.text, /\/snapshot restore/);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces two-step restore with real OV diff.to_write/to_delete, reads diff_text, and surfaces partial commit_oid', async () => {
    let reindexPolls = 0;
    let mode = 'normal';
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/snapshot/diff') {
        return {
          result: {
            path: req.search.get('path'),
            from_commit: req.search.get('from'),
            to_commit: req.search.get('to'),
            change_type: 'modified',
            diff_text: '--- a/old.md\n+++ b/old.md\n-old line\n+new line\n',
          },
        };
      }
      if (req.path === '/api/v1/snapshot/restore') {
        if (req.body.dry_run) {
          return {
            result: {
              result: 'dry_run',
              diff: {
                to_write: [{ path: 'events/old.md', size: 42 }],
                to_delete: ['events/merged.md'],
              },
            },
          };
        }
        if (mode === 'partial') {
          return {
            status: 500,
            error: {
              code: 'RESTORE_WRITEBACK_PARTIAL',
              message: 'partial writeback',
              details: {
                new_commit_oid: '4444444444dddddddddddddddddddddddddddddd',
                failed_writes: [['viking://~/memories/events/old.md', 'raw internal agfs io error']],
                failed_deletes: [],
                task_id: 'reindex_partial_1',
              },
            },
          };
        }
        return {
          result: {
            result: 'applied',
            new_commit_oid: '3333333333cccccccccccccccccccccccccccccc',
            written_paths: ['viking://~/memories/events/old.md'],
            deleted_paths: ['viking://~/memories/events/merged.md'],
            task_id: 'reindex_42',
          },
        };
      }
      if (req.path === '/api/v1/tasks/reindex_42') {
        reindexPolls += 1;
        return {
          result: {
            task_id: 'reindex_42',
            status: reindexPolls >= 2 ? 'completed' : 'running',
            stage: reindexPolls >= 2 ? 'done' : 'embedding',
          },
        };
      }
      return { result: {} };
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });

      // P1#2: snapshot_diff reads real OV result.diff_text
      const diffRes = await client.snapshotDiff({
        fromSnapshot: '1111111111',
        toSnapshot: '2222222222',
        path: 'viking://~/memories/events/old.md',
      });
      assert.equal(diffRes.data.empty, undefined);
      assert.match(diffRes.text, /-old line/);
      assert.match(diffRes.text, /\+new line/);

      // P1#1: dry_run parses real OV diff.to_write ([{ path }]) and diff.to_delete
      const preview = await client.snapshotRestore({ snapshotId: '1111111111', confirm: false });
      assert.equal(preview.data.dry_run, true);
      assert.equal(preview.data.noop, undefined);
      assert.deepEqual(preview.data.to_write, ['events/old.md']);
      assert.deepEqual(preview.data.to_delete, ['events/merged.md']);
      assert.match(preview.text, /回滚预览（尚未执行任何写入）/);
      assert.match(preview.text, /events\/old\.md/);
      assert.match(preview.text, /events\/merged\.md/);
      assert.doesNotMatch(preview.text, /\[object Object\]/);

      const applied = await client.snapshotRestore({ snapshotId: '1111111111', confirm: true });
      assert.equal(applied.data.restored, true);
      assert.equal(applied.data.commit_oid, '3333333333cccccccccccccccccccccccccccccc');
      assert.equal(applied.data.reindex_status, 'completed');
      assert.equal(reindexPolls, 2);
      assert.match(applied.text, /3333333333/);
      assert.match(applied.text, /文件与向量检索索引均已恢复完成/);

      // P2#7 + P1#8: RESTORE_WRITEBACK_PARTIAL surfaces new_commit_oid and strips raw error from [path, err] tuples
      mode = 'partial';
      const partial = await client.snapshotRestore({ snapshotId: '1111111111', confirm: true });
      assert.equal(partial.data.partial, true);
      assert.equal(partial.data.restored, false);
      assert.equal(partial.data.commit_oid, '4444444444dddddddddddddddddddddddddddddd');
      assert.deepEqual(partial.data.failed_writes, ['viking://~/memories/events/old.md']);
      assert.equal(partial.data.task_id, 'reindex_partial_1');
      assert.match(partial.text, /RESTORE_WRITEBACK_PARTIAL/);
      assert.match(partial.text, /4444444444/);
      assert.doesNotMatch(partial.text, /raw internal agfs io error/);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('retries transient poll errors within deadline and guards concurrent writes while a timed-out task is still pending', async () => {
    let pollCalls = 0;
    let taskStatus = 'running';
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/fs/tree' && req.search.get('uri')?.endsWith('/events')) {
        return { result: [{ uri: 'viking://~/memories/events/e1.md', isDir: false }] };
      }
      if (req.path === '/api/v1/fs/tree') return { result: [] };
      if (req.path === '/api/v1/snapshot/commit') {
        return { result: { result: 'created', commit_oid: 'aaaa111111222222333333444444555555666666', changed: ['e1.md'] } };
      }
      if (req.path === '/api/v1/compile') {
        return { status: 202, result: { task_id: 'cmp_retry_1', status: 'pending' } };
      }
      if (req.path === '/api/v1/tasks/cmp_retry_1') {
        pollCalls += 1;
        if (pollCalls === 1) return { status: 503, error: { code: 'UNAVAILABLE', message: 'transient blip' } };
        return { result: { task_id: 'cmp_retry_1', status: taskStatus, result: { total_adds: 0, total_updates: 1, total_deletes: 0 } } };
      }
      return { result: {} };
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      // Transient 503 on first poll, then times out while task still running -> sets pendingTask guard
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5, compileTimeoutMs: 30 });
      const pending = await client.compileMemory({ scope: 'events' });
      assert.equal(pending.data.pending, true);
      assert.ok(pollCalls >= 2, 'should retry after transient 503');

      // Concurrent write while backend task is still running is blocked by pendingTask guard
      await assert.rejects(() => client.compileMemory({ scope: 'events' }), (err) => {
        assert.equal(err.code, 'write_in_progress');
        return true;
      });

      // Once backend task finishes, pendingTask guard clears automatically
      taskStatus = 'completed';
      const next = await client.compileMemory({ scope: 'events' });
      assert.equal(next.data.compiled, true);
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('probes /compile/capabilities for document mode: returns friendly hint when unconfigured, runs pre/post snapshots when enabled', async () => {
    let caps = { configured: false, can_create: false, reason_code: 'NOT_CONFIGURED' };
    const compiledPayloads = [];
    const ov = await startMockOV(async (req) => {
      if (req.path === '/api/v1/compile/capabilities') return { result: caps };
      if (req.path === '/api/v1/fs/tree') {
        return { result: [{ uri: 'viking://~/resources/wiki/index.md', isDir: false }] };
      }
      if (req.path === '/api/v1/snapshot/commit') {
        return { result: { result: 'created', commit_oid: compiledPayloads.length ? 'bbbb222222' : 'aaaa111111', changed: ['resources/wiki/index.md'] } };
      }
      if (req.path === '/api/v1/compile') {
        compiledPayloads.push(req.body);
        return { status: 202, result: { task_id: 'cmp_doc_1', status: 'pending' } };
      }
      if (req.path === '/api/v1/tasks/cmp_doc_1') {
        return { result: { task_id: 'cmp_doc_1', status: 'completed', result: { to: 'viking://~/resources/wiki' } } };
      }
      return { result: {} };
    });
    const { dir, file } = makeTempOVConfig(ov.url);
    try {
      const client = new OVCompileSnapshotClient(file, { pollIntervalMs: 5 });

      // Local OV without --with-bot -> friendly hint, zero /compile calls
      const unconfigured = await client.compileDocument({
        from: ['viking://~/resources/inbox'],
        target: 'viking://~/resources/wiki',
        skill: 'viking://~/skills/wiki-builder',
      });
      assert.equal(unconfigured.data.unsupported, true);
      assert.match(unconfigured.text, /--with-bot/);
      assert.equal(compiledPayloads.length, 0);

      // Hosted or --with-bot OV -> pre-snapshot -> compile -> post-snapshot
      caps = { configured: true, can_create: true, reason_code: null };
      const ok = await client.compileDocument({
        from: ['viking://~/resources/inbox'],
        target: 'viking://~/resources/wiki',
        skill: 'viking://~/skills/wiki-builder',
        instruction: '按主题归档',
      });
      assert.equal(ok.data.compiled, true);
      assert.equal(ok.data.mode, 'document');
      assert.equal(ok.data.pre_oid, 'aaaa111111');
      assert.equal(ok.data.post_oid, 'bbbb222222');
      assert.deepEqual(compiledPayloads[0], {
        from: ['viking://~/resources/inbox'],
        to: 'viking://~/resources/wiki',
        skill: 'viking://~/skills/wiki-builder',
        instruction: '按主题归档',
      });
    } finally {
      await ov.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('openviking_memory_admin MCP tool gating & tolerance', () => {
  function setupActionService(ovCompileSnapshot) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-act-'));
    const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
    const store = new Store(path.join(dir, 'state.db'), logger);
    const authority = 'runtime-token';
    store.initializeCognition('codex', authority);
    const turnSeqs = new Set();
    const connectors = {
      isOwner: (event) => event.senderId === 'ou_owner',
      owner: () => ({ id: 'ou_owner' }),
      manifests: () => [],
    };
    const service = new ActionService({
      config: { workspace: dir, sendTimeoutMs: 10_000 },
      store,
      connectors,
      ovCompileSnapshot,
      hasTurnInput: (seq) => turnSeqs.has(seq),
      logger,
    });
    const record = (event) => {
      const row = store.ingest(event).inbound;
      turnSeqs.add(row.seq);
      return row;
    };
    const call = (tool, input) => service.call(tool, input, { authority });
    return {
      dir, store, service, record, call,
      cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
  }

  it('allows authenticated owner P2P, tolerates harmless cross-action fields, and hard-blocks group/non-owner/doc_comment', async () => {
    const calls = [];
    const fakeClient = {
      async compileMemory(args) { calls.push(['compile', args]); return { text: 'compiled ok', data: { compiled: true } }; },
      async snapshotLog(args) { calls.push(['log', args]); return { text: 'log ok', data: { entries: [] } }; },
    };
    const env = setupActionService(fakeClient);
    try {
      const ownerP2p = chatEvent({
        messageId: 'om_owner_p2p', chatId: 'oc_p2p', chatType: 'p2p',
        senderId: 'ou_owner', senderType: 'user', content: '帮我整理下记忆',
      });
      const ownerGroup = chatEvent({
        messageId: 'om_owner_group', chatId: 'oc_group', chatType: 'group',
        senderId: 'ou_owner', senderType: 'user', content: '帮我整理下记忆',
      });
      const ownerDoc = chatEvent({
        messageId: 'om_owner_doc', chatId: 'doc:docx:abc', chatType: 'doc_comment',
        senderId: 'ou_owner', senderType: 'user', content: '帮我整理下记忆',
      });
      const otherP2p = chatEvent({
        messageId: 'om_other_p2p', chatId: 'oc_other', chatType: 'p2p',
        senderId: 'ou_stranger', senderType: 'user', content: '帮我整理下记忆',
      });
      env.record(ownerP2p);
      env.record(ownerGroup);
      env.record(ownerDoc);
      env.record(otherP2p);

      // Harmless cross-action redundant fields (limit, message, confirm, empty from/skill/target/path/snapshot_id) are silently ignored on compile:
      const ok = await env.call('openviking_memory_admin', {
        action: 'compile',
        decision_id: 'message:om_owner_p2p',
        limit: 10,
        message: 'redundant note',
        confirm: false,
        from: [],
        skill: '',
        target: '',
        path: '',
        snapshot_id: '',
      });
      assert.equal(ok.text, 'compiled ok');
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], 'compile');

      // Group chat -> HARD REJECT
      await assert.rejects(
        () => env.call('openviking_memory_admin', { action: 'snapshot_log', decision_id: 'message:om_owner_group' }),
        (err) => err.code === 'p2p_required',
      );
      // Doc comment -> HARD REJECT
      await assert.rejects(
        () => env.call('openviking_memory_admin', { action: 'snapshot_log', decision_id: 'message:om_owner_doc' }),
        (err) => err.code === 'p2p_required',
      );
      // Non-owner P2P -> HARD REJECT
      await assert.rejects(
        () => env.call('openviking_memory_admin', { action: 'snapshot_log', decision_id: 'message:om_other_p2p' }),
        (err) => err.code === 'owner_required',
      );
      // Not exposed to read-only MCP handler:
      const roHandler = createMcpHandler({}, { readOnly: true });
      const roCall = await roHandler({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'openviking_memory_admin', arguments: {} },
      });
      assert.equal(roCall.result.isError, true);
      assert.match(roCall.result.content[0].text, /not available/);
    } finally {
      env.cleanup();
    }
  });

  it('hard-enforces server-side two-step confirmation for snapshot_restore (requires prior preview + different owner decision_id)', async () => {
    const restoreCalls = [];
    const fakeClient = {
      allowedUser: () => 'owner',
      async snapshotRestore(args) {
        restoreCalls.push(args);
        if (!args.confirm) {
          return {
            text: '回滚预览',
            data: { dry_run: true, snapshot_id: args.snapshotId, target: args.target, to_write: ['events/a.md'], to_delete: [] },
          };
        }
        return {
          text: '已回滚',
          data: { restored: true, confirmed: true, snapshot_id: args.snapshotId, target: args.target, commit_oid: 'cccc3333' },
        };
      },
    };
    const env = setupActionService(fakeClient);
    try {
      env.record(chatEvent({
        messageId: 'om_restore_req', chatId: 'oc_p2p', chatType: 'p2p',
        senderId: 'ou_owner', senderType: 'user', content: '回滚到 1111111111',
      }));

      // 1. Direct confirm=true without prior preview -> HARD BLOCKED
      await assert.rejects(
        () => env.call('openviking_memory_admin', {
          action: 'snapshot_restore',
          snapshot_id: '1111111111',
          confirm: true,
          decision_id: 'message:om_restore_req',
        }),
        (err) => err.code === 'restore_preview_required',
      );
      assert.equal(restoreCalls.length, 0);

      // 2. Run dry-run preview with om_restore_req
      const preview = await env.call('openviking_memory_admin', {
        action: 'snapshot_restore',
        snapshot_id: '1111111111',
        confirm: false,
        decision_id: 'message:om_restore_req',
      });
      assert.equal(preview.data.dry_run, true);
      assert.equal(restoreCalls.length, 1);

      // 3. Attempting confirm=true with the SAME decision_id -> HARD BLOCKED
      await assert.rejects(
        () => env.call('openviking_memory_admin', {
          action: 'snapshot_restore',
          snapshot_id: '1111111111',
          confirm: true,
          decision_id: 'message:om_restore_req',
        }),
        (err) => err.code === 'restore_confirmation_required',
      );
      assert.equal(restoreCalls.length, 1);

      // Owner now sends a new confirmation message:
      env.record(chatEvent({
        messageId: 'om_restore_confirm', chatId: 'oc_p2p', chatType: 'p2p',
        senderId: 'ou_owner', senderType: 'user', content: '确认',
      }));

      // 4. Attempting confirm=true for a DIFFERENT snapshot_id -> HARD BLOCKED
      await assert.rejects(
        () => env.call('openviking_memory_admin', {
          action: 'snapshot_restore',
          snapshot_id: '9999999999',
          confirm: true,
          decision_id: 'message:om_restore_confirm',
        }),
        (err) => err.code === 'restore_preview_required',
      );

      // 5. Confirm with NEW owner confirmation message (om_restore_confirm), even when response_to_id points to om_restore_req -> SUCCEEDS
      const applied = await env.call('openviking_memory_admin', {
        action: 'snapshot_restore',
        snapshot_id: '1111111111',
        confirm: true,
        decision_id: 'message:om_restore_confirm',
        response_to_id: 'message:om_restore_req',
      });
      assert.equal(applied.data.restored, true);
      assert.equal(restoreCalls.length, 2);

      // 6. Replaying confirm=true again without a new preview -> HARD BLOCKED (one-time use)
      await assert.rejects(
        () => env.call('openviking_memory_admin', {
          action: 'snapshot_restore',
          snapshot_id: '1111111111',
          confirm: true,
          decision_id: 'message:om_restore_confirm',
        }),
        (err) => err.code === 'restore_preview_required',
      );
    } finally {
      env.cleanup();
    }
  });
});

describe('large-scale stress guardrails (truncation, fast non-empty probe, numeric changed)', () => {
  it('inspectMemoryDirectory surfaces has_more truncation instead of reporting a misleading exact total', async () => {
    const requests = [];
    const client = new OVCompileSnapshotClient(null, {
      connection: {
        user: 'default',
        async json(route) {
          requests.push(route);
          if (route.startsWith('/api/v1/fs/stat?')) {
            return { status: 'ok', result: { isDir: false, uri: 'viking://~/memories/profile.md' } };
          }
          if (route.startsWith('/api/v1/fs/tree?')) {
            if (route.includes('events')) {
              return {
                status: 'ok',
                has_more: true,
                result: Array.from({ length: 998 }, (_, i) => ({
                  isDir: false,
                  uri: `viking://~/memories/events/2026/01/ev_${String(i).padStart(5, '0')}.md`,
                })),
              };
            }
            if (route.includes('entities')) {
              return {
                status: 'ok',
                has_more: false,
                result: [{ isDir: false, uri: 'viking://~/memories/entities/a.md' }],
              };
            }
            return { status: 'ok', has_more: false, result: [] };
          }
          if (route.startsWith('/api/v1/snapshot/log?')) {
            return { status: 'ok', result: [] };
          }
          throw new Error(`unexpected route: ${route}`);
        },
      },
    });

    const res = await client.inspectMemoryDirectory();
    assert.equal(res.data.truncated, true);
    assert.equal(res.data.total_files, 1000);
    const eventsCat = res.data.categories.find((c) => c.name === 'events');
    const entitiesCat = res.data.categories.find((c) => c.name === 'entities');
    assert.equal(eventsCat.truncated, true);
    assert.equal(entitiesCat.truncated, false);
    assert.match(res.text, /至少 1000 个文件，部分目录已达单次扫描上限/);
    assert.match(res.text, /events\/（998\+ 个文件，已达单次扫描上限）/);
    assert.match(res.text, /已扫描 998\+ 个文件，因目录较大未全量展开/);
    assert.match(res.text, /entities\/（1 个文件）/);
    assert.ok(requests.some((r) => r.includes('node_limit=1000')));
  });

  it('hasMemoryFiles uses fast node_limit=64 probe and paginates when first page has only subdirs', async () => {
    const routes = [];
    const client = new OVCompileSnapshotClient(null, {
      connection: {
        user: 'default',
        async json(route) {
          routes.push(route);
          if (route.includes('node_limit=64')) {
            // 64 subdirectories, no real files yet, has_more=true
            return {
              status: 'ok',
              has_more: true,
              result: Array.from({ length: 64 }, (_, i) => ({
                isDir: true,
                uri: `viking://~/memories/events/dir_${i}`,
              })),
            };
          }
          if (route.includes('offset=64')) {
            return {
              status: 'ok',
              has_more: false,
              result: [{ isDir: false, uri: 'viking://~/memories/events/dir_0/ev_1.md' }],
            };
          }
          throw new Error(`unexpected route: ${route}`);
        },
      },
    });

    const has = await client.hasMemoryFiles('viking://~/memories/events');
    assert.equal(has, true);
    assert.equal(routes.length, 2);
    assert.ok(routes[0].includes('node_limit=64'));
    assert.ok(routes[1].includes('offset=64'));
  });

  it('snapshotCommit parses numeric result.changed returned by real OpenViking server', async () => {
    const client = new OVCompileSnapshotClient(null, {
      connection: {
        user: 'default',
        async json(route) {
          assert.equal(route, '/api/v1/snapshot/commit');
          return {
            status: 'ok',
            result: {
              result: 'created',
              commit_oid: 'abcdef0123456789abcdef0123456789abcdef01',
              changed: 5021,
              ignored: 0,
            },
          };
        },
      },
    });

    const res = await client.snapshotCommit({ target: 'viking://~/memories', message: 'scale test' });
    assert.equal(res.data.changed, 5021);
    assert.match(res.text, /变动文件数：5021/);
  });
});
