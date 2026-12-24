#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Isolated real openviking-server large-scale stress benchmark (5k / 20k files)
// for `/ov memory`, `hasMemoryFiles`, `snapshot_*`, and `compile_capabilities` /
// `task_status`. Spawns an ephemeral local openviking-server in os.tmpdir(),
// generates synthetic memory files directly under AGFS local storage without
// calling external LLMs, runs OVCompileSnapshotClient against it, and cleans
// up the server process and temporary directory on exit.
//
// Usage:
//   node packages/daemon/scripts/stress-compile-snapshot.mjs [5000] [20000]
//   OV_SERVER_BIN=/path/to/openviking-server node packages/daemon/scripts/stress-compile-snapshot.mjs 5000

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { OVCompileSnapshotClient } from '../src/ov-compile-snapshot.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveServerBin() {
  if (process.env.OV_SERVER_BIN && fs.existsSync(process.env.OV_SERVER_BIN)) {
    return process.env.OV_SERVER_BIN;
  }
  const which = spawnSync('which', ['openviking-server'], { encoding: 'utf8' });
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim();
  }
  const venvBin = path.join(os.homedir(), '.local', 'venvs', 'openviking', 'bin', 'openviking-server');
  if (fs.existsSync(venvBin)) return venvBin;
  throw new Error('openviking-server not found; set OV_SERVER_BIN or install openviking-server in PATH');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function readServerMemoryMB(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rss = text.match(/^VmRSS:\s+(\d+)\s+kB/m);
    const hwm = text.match(/^VmHWM:\s+(\d+)\s+kB/m);
    return {
      rssMB: rss ? +(Number(rss[1]) / 1024).toFixed(1) : null,
      hwmMB: hwm ? +(Number(hwm[1]) / 1024).toFixed(1) : null,
    };
  } catch {
    return { rssMB: null, hwmMB: null };
  }
}

async function timed(name, fn) {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { name, ok: true, ms: +(performance.now() - t0).toFixed(1), value };
  } catch (error) {
    return {
      name,
      ok: false,
      ms: +(performance.now() - t0).toFixed(1),
      error: {
        code: error?.code ?? null,
        httpStatus: error?.httpStatus ?? null,
        timedOut: Boolean(error?.timedOut),
        message: String(error?.message ?? error),
      },
    };
  }
}

function generateSyntheticFiles(memoriesRoot, totalTarget) {
  const half = Math.floor(totalTarget / 2);
  const eventsDir = path.join(memoriesRoot, 'events');
  const entitiesDir = path.join(memoriesRoot, 'entities');
  const prefsDir = path.join(memoriesRoot, 'preferences');

  fs.writeFileSync(path.join(memoriesRoot, 'profile.md'), '# Profile\nSynthetic owner profile for stress test.\n');

  fs.mkdirSync(prefsDir, { recursive: true });
  for (let i = 0; i < 20; i += 1) {
    fs.writeFileSync(
      path.join(prefsDir, `pref_${String(i).padStart(3, '0')}.md`),
      `# Preference ${i}\nDo not modify during default compile.\n`,
    );
  }

  for (let m = 1; m <= 10; m += 1) {
    fs.mkdirSync(path.join(eventsDir, '2026', String(m).padStart(2, '0')), { recursive: true });
  }
  for (let i = 0; i < half; i += 1) {
    const m = String((i % 10) + 1).padStart(2, '0');
    fs.writeFileSync(
      path.join(eventsDir, '2026', m, `ev_${String(i).padStart(5, '0')}.md`),
      `# Event ${i}\nDate: 2026-${m}-01\nSummary: Synthetic event #${i}.\n`,
    );
  }

  for (let b = 0; b < 20; b += 1) {
    fs.mkdirSync(path.join(entitiesDir, `bucket_${String(b).padStart(2, '0')}`), { recursive: true });
  }
  for (let i = 0; i < half; i += 1) {
    const b = String(i % 20).padStart(2, '0');
    fs.writeFileSync(
      path.join(entitiesDir, `bucket_${b}`, `ent_${String(i).padStart(5, '0')}.md`),
      `# Entity ${i}\nType: project\nDescription: Synthetic entity #${i}.\n`,
    );
  }

  return { eventsCount: half, entitiesCount: half, prefsCount: 20, totalRealFiles: half * 2 + 20 + 1 };
}

async function runScale(serverBin, scale) {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), `ov-stress-${scale}-`));
  const dataDir = path.join(runDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const port = await freePort();
  const agfsPort = await freePort();
  const ovConfPath = path.join(runDir, 'ov.conf');
  const clientConfPath = path.join(runDir, 'client-ov.json');

  fs.writeFileSync(ovConfPath, JSON.stringify({
    server: { host: '127.0.0.1', port },
    storage: {
      workspace: dataDir,
      agfs: { port: agfsPort, backend: 'local' },
      vectordb: { backend: 'local' },
    },
    embedding: {
      dense: {
        provider: 'openai',
        api_key: 'sk-dummy-stress-test',
        model: 'text-embedding-3-small',
        api_base: 'http://127.0.0.1:1/v1',
        dimension: 1536,
      },
    },
    vlm: {
      provider: 'openai',
      api_key: 'sk-dummy-stress-test',
      model: 'gpt-4o-mini',
      api_base: 'http://127.0.0.1:1/v1',
    },
  }, null, 2));
  fs.writeFileSync(clientConfPath, JSON.stringify({
    url: `http://127.0.0.1:${port}`,
    account: 'default',
    user: 'default',
  }, null, 2));

  const proc = spawn(serverBin, ['--config', ovConfPath, '--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLogs = '';
  proc.stdout.on('data', (d) => { serverLogs = (serverLogs + d.toString()).slice(-16000); });
  proc.stderr.on('data', (d) => { serverLogs = (serverLogs + d.toString()).slice(-16000); });

  try {
    let healthy = false;
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) { healthy = true; break; }
      } catch {}
      if (proc.exitCode !== null) break;
    }
    if (!healthy) {
      throw new Error(`openviking-server failed to start (exit=${proc.exitCode}): ${serverLogs.slice(-1000)}`);
    }

    const memoriesRoot = path.join(dataDir, 'viking', 'default', 'user', 'default', 'memories');
    const genT0 = performance.now();
    const counts = generateSyntheticFiles(memoriesRoot, scale);
    const genMs = +(performance.now() - genT0).toFixed(1);

    const client = new OVCompileSnapshotClient(clientConfPath, {
      timeoutMs: 30_000,
      compileTimeoutMs: 25_000,
      restoreTimeoutMs: 25_000,
    });

    const results = [];
    const record = async (name, fn, summarize) => {
      const r = await timed(name, fn);
      const mem = readServerMemoryMB(proc.pid);
      const nodeRssMB = +(process.memoryUsage().rss / 1024 / 1024).toFixed(1);
      const entry = {
        scale,
        name,
        ok: r.ok,
        ms: r.ms,
        serverRssMB: mem.rssMB,
        serverHwmMB: mem.hwmMB,
        nodeRssMB,
        ...(r.ok ? { detail: summarize ? summarize(r.value) : undefined } : { error: r.error }),
      };
      results.push(entry);
      console.log(JSON.stringify(entry));
      return r;
    };

    await record('scanRealFiles(events)', () => client.scanRealFiles('viking://~/memories/events'), (v) => ({
      returnedCount: v.files.length,
      expectedCount: counts.eventsCount,
      hasMore: v.hasMore,
    }));
    await record('hasMemoryFiles(events)', () => client.hasMemoryFiles('viking://~/memories/events'), (v) => ({ hasFiles: v }));
    await record('inspectMemoryDirectory(all)', () => client.inspectMemoryDirectory(), (v) => ({
      total_files: v.data.total_files,
      truncated: v.data.truncated,
      expected_total: counts.totalRealFiles,
      categories: v.data.categories.map((c) => ({ name: c.name, count: c.count, truncated: c.truncated })),
      headerLine: v.text.split('\n', 1)[0],
    }));
    await record('inspectMemoryDirectory(events)', () => client.inspectMemoryDirectory({ category: 'events' }), (v) => ({
      total_files: v.data.total_files,
      truncated: v.data.truncated,
      headerLine: v.text.split('\n', 1)[0],
    }));
    await record('compileCapabilities', () => client.compileCapabilities(), (v) => v.data);

    const snap1 = await record('snapshotCommit(initial)', () => client.snapshotCommit({
      target: 'viking://~/memories',
      message: `Initial ${scale}-file snapshot`,
    }), (v) => v.data);
    await record('snapshotCommit(noop)', () => client.snapshotCommit({
      target: 'viking://~/memories',
      message: `Noop ${scale}-file snapshot`,
    }), (v) => v.data);

    // Mutate 5 files (3 modified, 1 deleted, 1 added)
    fs.appendFileSync(path.join(memoriesRoot, 'events', '2026', '01', 'ev_00000.md'), '\nUpdated.\n');
    fs.appendFileSync(path.join(memoriesRoot, 'events', '2026', '02', 'ev_00001.md'), '\nUpdated.\n');
    fs.appendFileSync(path.join(memoriesRoot, 'entities', 'bucket_00', 'ent_00000.md'), '\nUpdated.\n');
    fs.unlinkSync(path.join(memoriesRoot, 'events', '2026', '03', 'ev_00002.md'));
    fs.writeFileSync(path.join(memoriesRoot, 'events', '2026', '01', 'ev_added_new.md'), '# Added Event\n');

    const snap2 = await record('snapshotCommit(incremental)', () => client.snapshotCommit({
      target: 'viking://~/memories',
      message: `Incremental ${scale}-file snapshot`,
    }), (v) => v.data);
    await record('snapshotLog', () => client.snapshotLog({ target: 'viking://~/memories', limit: 10 }), (v) => ({
      total: v.data.total,
    }));

    const oid1 = snap1.ok ? snap1.value?.data?.commit_oid : null;
    const oid2 = snap2.ok ? snap2.value?.data?.commit_oid : null;
    if (oid1 && oid2) {
      await record('snapshotDiff(dir)', () => client.snapshotDiff({
        fromSnapshot: oid1,
        toSnapshot: oid2,
        target: 'viking://~/memories',
      }), (v) => ({ total: v.data.total, changesCount: v.data.changes.length }));
      await record('snapshotDiff(file)', () => client.snapshotDiff({
        fromSnapshot: oid1,
        toSnapshot: oid2,
        path: 'viking://~/memories/events/2026/01/ev_00000.md',
        target: 'viking://~/memories',
      }), (v) => ({ empty: Boolean(v.data.empty), diffLen: v.data.diff?.length ?? 0 }));
      await record('snapshotRestore(dry_run)', () => client.snapshotRestore({
        snapshotId: oid1,
        target: 'viking://~/memories',
        confirm: false,
      }), (v) => ({
        to_write: v.data.to_write?.length ?? 0,
        to_delete: v.data.to_delete?.length ?? 0,
      }));
      const restored = await record('snapshotRestore(confirm)', () => client.snapshotRestore({
        snapshotId: oid1,
        target: 'viking://~/memories',
        confirm: true,
        message: `Restore ${scale}-file to snap1`,
      }), (v) => v.data);
      const taskId = restored.ok ? restored.value?.data?.task_id : null;
      if (taskId) {
        await record('taskStatus(reindex_task)', () => client.taskStatus({ taskId }), (v) => ({
          status: v.data.status,
          task_type: v.data.task_type,
        }));
      }
    }

    const failed = results.filter((r) => !r.ok);
    return { scale, genMs, passed: results.length - failed.length, total: results.length, failed };
  } finally {
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1500));
    if (proc.exitCode === null) proc.kill('SIGKILL');
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

async function main() {
  const serverBin = resolveServerBin();
  const scales = process.argv.slice(2).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  const targets = scales.length ? scales : [5000, 20000];
  const summary = [];
  for (const scale of targets) {
    console.log(`\n=== Isolated real OV stress test (${scale} files) ===`);
    summary.push(await runScale(serverBin, scale));
  }
  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify(summary, null, 2));
  if (summary.some((s) => s.failed.length > 0)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
