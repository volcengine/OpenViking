// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { spawn } from 'node:child_process';
import { closeSync } from 'node:fs';

let cliRunning = false;
const report = (message) => {
  if (process.connected) process.send(message, () => {});
};

// Only this session leader sends group signals. PID 0 always refers to its
// current group, even when the worker CLI has already exited.
process.on('SIGTERM', () => {});
process.on('message', (message) => {
  if (message === 'cancel') {
    process.kill(0, 'SIGTERM');
    report('term');
  } else if (message === 'kill') {
    process.kill(0, 'SIGKILL');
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
    // Leave the output descriptors with the CLI. The daemon observes EOF
    // independently of the supervisor and can drain output even after KILL.
    closeSync(1);
    closeSync(2);
  }
});
