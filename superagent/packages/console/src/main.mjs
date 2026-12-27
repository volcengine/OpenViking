#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0


import { onShutdown } from '../../daemon/src/platform/index.mjs';
import { refreshRuntimePath } from '../../daemon/src/platform/runtime-path.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureShortLauncher } from './publisher.mjs';
import { cleanPm2ControlEnv, createUpgradeServer, scheduleConsoleRestart } from './server.mjs';
import { createConsoleServer } from './console/server.mjs';
import { defaultReleaseLink } from './targets.mjs';

// Hand-over (ecosystem.config.cjs): a release from before the rename started
// this one as superagent-updater. Serve nothing under that name: the `ovsa`
// that asked is waiting for /ready, and gets it from superagent-console.
if (process.env.name === 'superagent-updater') {
  scheduleConsoleRestart({
    release: fileURLToPath(new URL('../../../', import.meta.url)),
    pm2Bin: process.env.PM2_BIN || 'pm2',
    pm2Env: cleanPm2ControlEnv(),
  });
  if (typeof process.send === 'function') process.send('ready');
  // Still here after a minute: the restart did not take. Exit, and pm2 tries again.
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  process.exit(1);
}

// The console restarts on the new release after an upgrade, so the first one
// that knows `ovsa` adds its launcher to a home that predates it.
await ensureShortLauncher(path.dirname(path.resolve(process.env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink()))).catch(() => {});

await refreshRuntimePath();
const upgradeServer = await createUpgradeServer();

// The console's pages are served next to the upgrade socket. They must never
// keep upgrades from working: while the port is in use (the superagent-web of
// an older release, until an upgrade removes it) the console waits for it.
let consoleServer = null;
async function startConsole(retry = false) {
  consoleServer = await createConsoleServer({ jobs: upgradeServer.jobs }).catch((error) => {
    if (!retry) process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'warn', message: 'console_unavailable', error: String(error?.message ?? error) })}\n`);
    setTimeout(startConsole, 30_000, true).unref();
    return null;
  });
}
if (process.env.OV_SUPERAGENT_CONSOLE_PORT !== 'off') await startConsole();
if (typeof process.send === 'function') process.send('ready');

async function stop() {
  await consoleServer?.close();
  await upgradeServer.close();
  process.exit(0);
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
// Windows PM2 stops a process by sending a shutdown message, not a signal.
onShutdown(stop);
