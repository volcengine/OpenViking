// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createConsoleServer } from './server.mjs';

const [archiveArg, portArg = '3740'] = process.argv.slice(2);
const port = Number(portArg);
// Port 0 asks the OS for an unused port when comparing several archives.
if (!archiveArg || !/^\d+$/.test(portArg) || port > 65535) {
  throw new Error('Usage: node packages/console/src/console/archive.mjs <archive-directory> [port]');
}

const archive = path.resolve(archiveArg);
const dataDir = path.join(archive, 'index');
const { source, cutoff_ms: cutoff, window_start_ms: start } = JSON.parse(await readFile(path.join(archive, 'raw', 'manifest.json'), 'utf8'));
if (typeof source !== 'string' || !source.trim() || !Number.isSafeInteger(cutoff)
    || !Number.isSafeInteger(start) || start < 0 || start >= cutoff) {
  throw new Error('The archive manifest must have a source name and a valid time range');
}
await access(path.join(dataDir, 'superagent.sqlite3'));
const snapshotDate = new Date(cutoff).toISOString().slice(0, 10);
const displayName = `${source.trim().slice(0, 18)} · ${snapshotDate} 只读归档`;
const stateDir = await mkdtemp(path.join(os.tmpdir(), 'ovsa-archive-console-'));
const config = path.join(stateDir, 'console.json');

try {
  const manifest = {
    version: 1,
    defaultInstance: 'archive',
    env: {},
    agents: [{
      id: 'archive', displayName, channel: 'lark', profile: 'archive', port: 1, model: 'archive',
      dataDir, workspace: path.join(stateDir, 'workspace'), ovConfig: path.join(stateDir, 'openviking.json'),
    }],
  };
  await writeFile(config, JSON.stringify(manifest), { mode: 0o600 });

  const consoleServer = await createConsoleServer({
    host: '127.0.0.1', port, apiKey: null, readOnly: true,
    qualityAnalysis: {},
    archiveWindow: { start, end: cutoff, analysisDir:path.join(archive,'analysis','lifecycle') },
    // Runtime transcript lookups stay within the snapshot's private state directory.
    env: { HOME: stateDir, OV_SUPERAGENT_CONFIG: config, OV_SUPERAGENT_TIMER_STORAGE: 'sqlite' },
    fetchImpl: async () => { throw new Error('No live services in an archive'); },
    larkReader: {
      read: async () => ({ state: 'unknown', bot: null, chats: { state: 'unknown', items: [], hasMore: false } }),
      avatar: async () => null,
    },
    service: {
      read: async () => ({ writable: false, controllable: false, process: { state: 'absent' }, installed: { version: null }, job: null, busy: null }),
      logs: async (_agent, { stream }) => ({ stream, missing: true, continues: false, earlier: false, next: 0, lines: [] }),
    },
    remoteSources: {
      handle: async () => ({ status: 403, body: { error: 'forbidden' } }),
      close() {},
    },
    logger: { error: (name, details) => console.error(name, details.error) },
  });
  console.log(`${displayName}\n${consoleServer.url}#/quality`);

  try {
    await new Promise((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  } finally {
    await consoleServer.close();
  }
} finally {
  await rm(stateDir, { recursive: true, force: true });
}
