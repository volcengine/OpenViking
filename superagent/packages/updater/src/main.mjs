#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0


import { onShutdown } from '../../daemon/src/platform/index.mjs';
import path from 'node:path';
import { ensureShortLauncher } from './publisher.mjs';
import { createUpdaterServer } from './server.mjs';
import { createConsoleServer } from './console/server.mjs';
import { defaultReleaseLink } from './targets.mjs';

// The updater restarts on the new release after an upgrade, so the first one
// that knows `ovsa` adds its launcher to a home that predates it.
await ensureShortLauncher(path.dirname(path.resolve(process.env.OV_SUPERAGENT_UPDATER_RELEASE_LINK || defaultReleaseLink()))).catch(() => {});

const updater = await createUpdaterServer();

// The console is a read-only view next to the upgrade socket. It must never
// keep upgrades from working: while its port is in use (the superagent-web of
// an older release, until an upgrade removes it) the console waits for it.
let consoleServer = null;
async function startConsole(retry = false) {
  consoleServer = await createConsoleServer().catch((error) => {
    if (!retry) process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'warn', message: 'console_unavailable', error: String(error?.message ?? error) })}\n`);
    setTimeout(startConsole, 30_000, true).unref();
    return null;
  });
}
if (process.env.OV_SUPERAGENT_CONSOLE_PORT !== 'off') await startConsole();
if (typeof process.send === 'function') process.send('ready');

async function stop() {
  await consoleServer?.close();
  await updater.close();
  process.exit(0);
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
// Windows PM2 stops a process by sending a shutdown message, not a signal.
onShutdown(stop);
