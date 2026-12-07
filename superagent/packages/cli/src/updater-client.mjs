// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { noticeDir, writeRestartNotices } from '../../daemon/src/restart-notice.mjs';
import { superagentHome } from './manifest.mjs';
import http from 'node:http';
import { t } from './i18n.mjs';

// How `ovsa restart` and `ovsa upgrade` drive the updater:
//   1. POST /v1/updater (blocking): the updater publishes the release when
//      upgrading, and restarts itself onto `current` when it is not there yet.
//      The command waits until the updater answers /ready from that release.
//   2. POST /v1/jobs: the restart or upgrade itself, answered at once with a
//      job id. The updater does the work, so it survives this command and the
//      instance that ran it being restarted.
//   3. With --wait, GET /v1/jobs/<id> until the job has finished.

function updaterRequest({ socketPath, method = 'GET', path, body = null, token = '', timeoutMs = 10_000 }) {
  const payload = body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      path,
      method,
      headers: {
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        // The Windows endpoint is a named pipe whose name cannot prove who answers.
        ...(token ? { 'x-superagent-token': token } : {}),
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        } catch {
          reject(new Error(`updater returned invalid JSON (${response.statusCode})`));
        }
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('updater request timed out')));
    request.once('error', reject);
    request.end(payload ?? undefined);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function updaterStatus(socketPath) {
  const response = await updaterRequest({ socketPath, path: '/ready', timeoutMs: 1500 }).catch(() => null);
  return response?.status === 200 ? response.body : null;
}

// Step 1. `restartDirect` starts the updater through PM2 from the installed
// release; it is used only when no updater with this API answers (not running,
// or from a release before it), so it never cuts a running job short.
export async function prepareUpdater({
  socketPath,
  token = '',
  upgrade = false,
  restart = false,
  restartDirect,
  readyOptions: { attempts = 120, intervalMs = 500 } = {},
}) {
  const ask = () => updaterRequest({
    socketPath, method: 'POST', path: '/v1/updater', body: { upgrade, restart }, token,
    // Publishing downloads a whole release (or runs the Windows installer).
    timeoutMs: 1_800_000,
  }).catch(() => null);
  let response = await ask();
  if (!response || response.status === 404) {
    await restartDirect();
    response = await ask();
  }
  if (!response) throw new Error(t(`连不上升级服务（${socketPath}）`, `The updater is not reachable on ${socketPath}`));
  if (response.status !== 200) throw new Error(response.body?.error || `updater returned ${response.status}`);
  const state = response.body;
  if (!state.restarting) return state;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(intervalMs);
    const ready = await updaterStatus(socketPath);
    if (ready?.status === 'ready' && ready.pid !== state.pid && ready.release === state.release) return state;
  }
  throw new Error(t(`升级服务没有在 ${state.release} 上重新就绪`, `The updater did not come back on ${state.release}`));
}

// Before step 2: one notice per instance the job restarts, read once by that
// instance when it comes back (daemon/src/restart-notice.mjs).
export function leaveRestartNotices({ env = process.env, target, targets, action, note = null }) {
  const ids = target === 'all' ? Object.keys(targets) : Object.hasOwn(targets, target) ? [target] : [];
  if (ids.length === 0) return;
  const dir = env.OV_SUPERAGENT_RESTART_NOTICE_DIR || noticeDir(superagentHome(env));
  writeRestartNotices(dir, ids, { action, note });
}

// Takes `--note <text>` out of args.
export function takeNote(args) {
  const rest = [];
  let note = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--note') {
      note = args[i + 1];
      if (note === undefined) throw new Error('--note needs a text');
      i += 1;
    } else rest.push(args[i]);
  }
  return { note, rest };
}

// Step 2 and, with `wait`, step 3. Returns the exit code.
export async function runUpdaterJob({ socketPath, token = '', body, wait = false, stdout, stderr, intervalMs = 1000, timeoutMs = 1_800_000 }) {
  const response = await updaterRequest({ socketPath, method: 'POST', path: '/v1/jobs', body, token });
  if (response.status !== 202) throw new Error(response.body?.error || `updater returned ${response.status}`);
  const { jobId } = response.body;
  if (!wait) {
    stdout.write(t(`任务 ${jobId} 已交给升级服务；加 --wait 可等待结果\n`, `Job ${jobId} accepted by the updater; add --wait to follow it\n`));
    return 0;
  }
  stdout.write(t(`任务 ${jobId} 已交给升级服务，等待完成…\n`, `Job ${jobId} accepted by the updater; waiting for it…\n`));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const poll = await updaterRequest({ socketPath, path: `/v1/jobs/${jobId}`, token }).catch(() => null);
    if (poll?.status === 404) throw new Error(t(`升级服务没有任务 ${jobId}（它可能重启过）`, `The updater has no job ${jobId} (it may have restarted)`));
    const job = poll?.status === 200 ? poll.body : null;
    if (job?.status === 'succeeded') {
      const { apps = [], skipped = [], release } = job.result ?? {};
      const restarted = apps.filter((app) => !skipped.includes(app));
      stdout.write(t(
        `任务 ${jobId} 完成：${restarted.join('、') || '没有进程'} 已就绪${skipped.length ? `；${skipped.join('、')} 已在该版本，未重启` : ''}（${release}）\n`,
        `Job ${jobId} succeeded: ${restarted.join(', ') || 'nothing'} ready${skipped.length ? `; ${skipped.join(', ')} already on the release, not restarted` : ''} (${release})\n`));
      return 0;
    }
    if (job?.status === 'failed') {
      stderr.write(t(`任务 ${jobId} 失败：${job.error}\n`, `Job ${jobId} failed: ${job.error}\n`));
      return 1;
    }
    if (Date.now() + intervalMs > deadline) {
      throw new Error(t(`等待任务 ${jobId} 超时；升级服务仍在执行`, `Timed out waiting for job ${jobId}; the updater keeps working on it`));
    }
    await sleep(intervalMs);
  }
}
