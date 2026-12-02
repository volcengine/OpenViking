// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const supervisor = fileURLToPath(new URL('./worker-group-entry.mjs', import.meta.url));
const run = promisify(execFile);
const TERM_GRACE_MS = 2_000;
const PROBE_RETRY_MS = 1_000;
const POLL_MS = 50;

async function hasLiveMembers(pgid) {
  // Linux installations can lack ps. Skip zombies, which can remain in the
  // group until an unrelated parent reaps them (or indefinitely in containers).
  if (process.platform === 'linux') {
    for (const pid of await fs.readdir('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === pgid) continue;
      let stat;
      try { stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8'); } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
        throw error;
      }
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(group) === pgid && state !== 'Z' && state !== 'X') return true;
    }
    return false;
  }
  const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='],
    { timeout: 1_000, killSignal: 'SIGKILL' });
  return stdout.trim().split('\n').some((line) => {
    const [pid, group, state] = line.trim().split(/\s+/);
    return Number(group) === pgid && Number(pid) !== pgid && !/^[ZX]/.test(state);
  });
}

async function waitForGroupExit(pgid) {
  let failureDeadline;
  for (;;) {
    try {
      if (!await hasLiveMembers(pgid)) return;
      failureDeadline = undefined;
    } catch (error) {
      failureDeadline ??= performance.now() + PROBE_RETRY_MS;
      if (performance.now() >= failureDeadline) {
        throw new Error(`Could not verify worker process group exit: ${error.message}`, { cause: error });
      }
    }
    await delay(POLL_MS);
  }
}

// Keep a process in the original session until both the CLI and its output
// have settled. Only that process can signal its own group, via private IPC.
export function spawnWorkerGroup(spawn, command, args, { cwd, env }, logger) {
  const child = spawn(process.execPath, [supervisor], {
    cwd, env: { ...env, NODE_OPTIONS: '' }, detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const outcome = Promise.withResolvers();
  const term = Promise.withResolvers();
  const streamClosed = (stream) => new Promise((resolve) => stream.once('close', resolve));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => {
    outcome.resolve({ code, signal });
    term.resolve(false);
    resolve(signal);
  }));
  child.once('error', (error) => {
    term.resolve(false);
    outcome.reject(error);
  });
  child.on('message', (message) => {
    if (message === 'term') term.resolve(true);
    else outcome.resolve(message);
  });
  const send = (message) => {
    if (child.connected) child.send(message, () => {});
  };
  send({ command, args, env });

  let cancellation;
  const done = (async () => {
    const [result] = await Promise.all([outcome.promise, streamClosed(child.stdout), streamClosed(child.stderr)]);
    if (cancellation) {
      const cleanupError = await cancellation;
      if (cleanupError) throw cleanupError;
    }
    send('release');
    if (result.error) throw new Error(result.error);
    return result;
  })();
  async function cancel() {
    send('cancel');
    const termSent = await term.promise;
    if (!child.pid) return;
    if (termSent) await delay(TERM_GRACE_MS);
    // A TERM handler can hand work off to another group member between reads
    // of the process table. Check membership only after the supervisor has
    // delivered SIGKILL to its own group.
    send('kill');
    if (await exited !== 'SIGKILL') {
      throw new Error('Could not verify worker process group exit: supervisor exited before SIGKILL');
    }
    await waitForGroupExit(child.pid);
  }
  return {
    child, done,
    stop(explicit) {
      if (explicit) {
        cancellation ??= cancel().catch((error) => {
          logger?.warn?.('worker_group_cleanup_failed', { pgid: child.pid, error: error.message });
          return error;
        });
      } else if (!cancellation) send('shutdown');
    },
  };
}
