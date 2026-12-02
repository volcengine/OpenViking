// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const launcher = fileURLToPath(new URL('./worker-group-entry.mjs', import.meta.url));
const run = promisify(execFile);
const TERM_GRACE_MS = 2_000;
const CONTROL_TIMEOUT_MS = 2_000;
const GROUP_EXIT_TIMEOUT_MS = 2_000;
const PROBE_RETRY_MS = 1_000;
const POLL_MS = 50;

const isLive = (state) => !/^[ZXx]/.test(state);
const withTimeout = (promise) => Promise.race([promise, delay(CONTROL_TIMEOUT_MS, undefined, { ref: false })]);
const cleanupError = (reason, cause) => new Error(`Could not verify worker process group exit: ${reason}`, { cause });

async function linuxProcess(pid) {
  let stat;
  try { stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
  const [state, parent, group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { state, parent: Number(parent), group: Number(group), session: Number(session) };
}

function requireSupervisor(leader, launcherPid, pgid) {
  if (!leader || leader.parent !== launcherPid || leader.group !== pgid) {
    throw new Error('the original supervisor is no longer held by its launcher');
  }
}

async function hasLiveMembers(launcherPid, pgid) {
  // Linux installations can lack ps. Skip zombies, which can remain in the
  // group until an unrelated parent reaps them (or indefinitely in containers).
  if (process.platform === 'linux') {
    const leader = await linuxProcess(pgid);
    requireSupervisor(leader, launcherPid, pgid);
    if (isLive(leader.state)) return true;
    let live = false;
    for (const pid of await fs.readdir('/proc')) {
      if (!/^\d+$/.test(pid) || Number(pid) === pgid) continue;
      const entry = await linuxProcess(pid);
      if (entry?.group === pgid && entry.session === leader.session && isLive(entry.state)) {
        live = true;
        break;
      }
    }
    requireSupervisor(await linuxProcess(pgid), launcherPid, pgid);
    return live;
  }
  const { stdout } = await run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'stat='],
    { timeout: 1_000, killSignal: 'SIGKILL' });
  const entries = stdout.trim().split('\n').map((line) => {
    const [pid, parent, group, state] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), group: Number(group), state };
  });
  requireSupervisor(entries.find(({ pid }) => pid === pgid), launcherPid, pgid);
  return entries.some(({ group, state }) => group === pgid && isLive(state));
}

async function waitForGroupExit(launcherPid, pgid) {
  const exitDeadline = performance.now() + GROUP_EXIT_TIMEOUT_MS;
  let failureDeadline;
  let failure;
  for (;;) {
    try {
      if (!await hasLiveMembers(launcherPid, pgid)) return;
      failureDeadline = undefined;
      failure = undefined;
    } catch (error) {
      failure = error;
      failureDeadline ??= performance.now() + PROBE_RETRY_MS;
    }
    const now = performance.now();
    if (now >= exitDeadline || (failureDeadline !== undefined && now >= failureDeadline)) {
      throw cleanupError(failure?.message ?? 'members remain alive after KILL', failure);
    }
    await delay(POLL_MS);
  }
}

// Keep a process in the original session until both the CLI and its output
// have settled. Only that process can signal its own group, via private IPC.
export function spawnWorkerGroup(spawn, command, args, { cwd, env }, logger) {
  const child = spawn(process.execPath, [launcher], {
    cwd, env: { ...env, NODE_OPTIONS: '' }, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const outcome = Promise.withResolvers();
  const term = Promise.withResolvers();
  const inspect = Promise.withResolvers();
  const supervisorExit = Promise.withResolvers();
  let killAcknowledged = false;
  let inspectionError;
  let pgid;
  const streamClosed = (stream) => new Promise((resolve) => stream.once('close', resolve));
  const closed = (code, signal) => {
    outcome.resolve({ code, signal });
    term.resolve(false);
    inspect.resolve(false);
    supervisorExit.resolve(null);
  };
  child.stdin?.on('error', () => {});
  child.once('close', closed);
  child.once('disconnect', () => {
    term.resolve(false);
    inspect.resolve(false);
  });
  child.once('error', (error) => {
    term.resolve(false);
    inspect.resolve(false);
    outcome.reject(error);
  });
  child.on('message', (message) => {
    if (message === 'term') term.resolve(true);
    else if (message === 'killing') killAcknowledged = true;
    else if (message.type === 'supervisor') pgid = message.pgid;
    else if (message.type === 'inspect') inspect.resolve(message.pgid);
    else if (message.type === 'inspection-error') inspectionError = message.error;
    else if (message.type === 'supervisor-exit') {
      supervisorExit.resolve(message);
      closed(message.code, message.signal);
    }
    else outcome.resolve(message);
  });
  const send = (message) => {
    if (child.connected) child.send(message, () => {});
  };
  send({ command, args, env });

  let cancellation;
  const done = (async () => {
    const [result] = await Promise.all([outcome.promise, streamClosed(child.stdout), streamClosed(child.stderr)]);
    const failure = cancellation && await cancellation;
    if (failure) {
      if (child.connected) child.disconnect();
      child.unref();
      throw failure;
    }
    send('release');
    if (result.error) throw new Error(result.error);
    return result;
  })();
  async function cancel() {
    try {
      send('cancel');
      if (!await withTimeout(term.promise)) throw cleanupError('supervisor unavailable before acknowledging TERM');
      const earlyExit = await Promise.race([
        delay(TERM_GRACE_MS, undefined, { ref: false }), supervisorExit.promise,
      ]);
      if (earlyExit) throw cleanupError('supervisor exited before the group KILL request');
      send('kill');
      const heldPgid = await withTimeout(inspect.promise);
      if (!heldPgid) throw cleanupError('supervisor unavailable for the group KILL request');
      // Inspect only while the launcher holds the original supervisor's PID.
      // The supervisor must be dead before an empty group scan can succeed.
      await waitForGroupExit(child.pid, heldPgid);
    } finally {
      child.stdin?.end();
    }
    const exit = await withTimeout(supervisorExit.promise);
    if (inspectionError) throw cleanupError(inspectionError);
    if (!killAcknowledged || exit?.signal !== 'SIGKILL') {
      throw cleanupError('supervisor did not confirm the group KILL request');
    }
  }
  return {
    child, done,
    stop(explicit) {
      if (explicit) {
        cancellation ??= cancel().catch((error) => {
          // A stalled supervisor may never forward the CLI result. The
          // cleanup failure can settle its outcome while the pipes drain.
          outcome.resolve({ error: error.message });
          logger?.warn?.('worker_group_cleanup_failed', { pgid, error: error.message });
          return error;
        });
      } else if (!cancellation) send('shutdown');
    },
  };
}
