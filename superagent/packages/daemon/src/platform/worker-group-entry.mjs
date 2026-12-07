// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawn } from 'node:child_process';
import { closeSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const report = (message, callback = () => {}) => {
  if (process.connected) process.send(message, callback);
  else callback();
};

function superviseGroup() {
  let cliRunning = false;
  // Only this session leader signals the group it belongs to.
  process.on('SIGTERM', () => {});
  process.on('message', (message) => {
    if (message === 'cancel') {
      process.kill(0, 'SIGTERM');
      report('term');
    } else if (message === 'kill') {
      report('killing', () => process.kill(0, 'SIGKILL'));
    } else if (message === 'shutdown') {
      if (cliRunning) process.kill(0, 'SIGTERM');
    } else if (message === 'release') {
      process.disconnect();
    } else {
      const { command, args, env } = message;
      const child = spawn(command, args, { env, stdio: ['ignore', 'inherit', 'inherit'] });
      cliRunning = true;
      child.once('error', (error) => {
        cliRunning = false;
        report({ error: error.message });
      });
      child.once('exit', (code, signal) => {
        cliRunning = false;
        report({ code, signal });
      });
      closeSync(1);
      closeSync(2);
    }
  });
}

function launchGroup() {
  const group = spawn(process.execPath, [fileURLToPath(import.meta.url), 'supervise'], {
    detached: true, stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  // Only the CLI keeps the output pipes once it has started.
  closeSync(1);
  closeSync(2);
  report({ type: 'supervisor', pgid: group.pid });
  group.on('message', (message) => report(message));
  group.once('error', (error) => report({ error: error.message }));
  group.once('close', (code, signal) => {
    report({ type: 'supervisor-exit', code, signal }, () => {
      if (process.connected) process.disconnect();
    });
  });
  process.on('disconnect', () => {
    // The daemon may give up while the supervisor is stopped and cannot
    // handle IPC. Keep the direct child referenced until it is reaped.
    group.kill('SIGKILL');
  });
  process.on('message', (message) => {
    if (!group.connected) return;
    group.send(message, () => {});
    if (message !== 'kill') return;
    report({ type: 'inspect', pgid: group.pid });
    // The launcher is outside the worker group. Blocking its event loop keeps
    // libuv from reaping the supervisor until the daemon closes this pipe.
    // The supervisor's unreaped PID pins the original PGID throughout inspection.
    try { readSync(0, Buffer.alloc(1)); } catch (error) {
      report({ type: 'inspection-error', error: error.message });
    }
  });
}

if (process.argv[2] === 'supervise') superviseGroup();
else launchGroup();
