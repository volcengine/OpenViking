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
const POLL_MS = 50;

async function hasLiveMembers(pgid) {
  // Linux installations can lack ps. Skip zombies, which can remain in the
  // group until an unrelated parent reaps them (or indefinitely in containers).
  if (process.platform === 'linux') {
    for (const pid of await fs.readdir('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === pgid) continue;
      let stat;
      try { stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8'); } catch (error) {
        if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) continue;
        throw error;
      }
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(group) === pgid && state !== 'Z' && state !== 'X') return true;
    }
    return false;
  }
  const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], { timeout: 1_000 });
  return stdout.trim().split('\n').some((line) => {
    const [pid, group, state] = line.trim().split(/\s+/);
    return Number(group) === pgid && Number(pid) !== pgid && !/^[ZX]/.test(state);
  });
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
    resolve();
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
    if (cancellation) await cancellation;
    send('release');
    if (cancellation) await exited;
    if (result.error) throw new Error(result.error);
    return result;
  })();
  async function cancel() {
    send('cancel');
    const termSent = await term.promise;
    if (!child.pid) return;
    let logged = false;
    const stillRunning = async () => {
      try { return await hasLiveMembers(child.pid); } catch (error) {
        if (!logged) logger?.warn?.('worker_group_check_failed', { error: error.message });
        logged = true;
        return true;
      }
    };
    const deadline = performance.now() + (termSent ? TERM_GRACE_MS : 0);
    while (await stillRunning()) {
      if (performance.now() >= deadline) {
        send('kill');
        await exited;
        while (await stillRunning()) await delay(POLL_MS);
        return;
      }
      await delay(POLL_MS);
    }
  }
  return {
    child, done,
    stop(explicit) {
      if (explicit) cancellation ??= cancel();
      else if (!cancellation) send('shutdown');
    },
  };
}
