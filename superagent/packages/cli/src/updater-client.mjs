// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import http from 'node:http';
import { jobFinished } from '../../updater/src/jobs.mjs';
import { t } from './i18n.mjs';

// The CLI's side of the updater's job API: POST /v1/restart or /v1/upgrade is
// answered at once with a job id (202) and the updater does the work, so it
// survives this command, and the instance that ran it, being restarted.
// GET /v1/jobs/<id> says how the job ended.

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

// The updater's /ready answer, or null when nothing answers.
export async function updaterStatus(socketPath) {
  const response = await updaterRequest({ socketPath, path: '/ready', timeoutMs: 1500 }).catch(() => null);
  return response?.status === 200 ? response.body : null;
}

// Posts a job and resolves to { jobId } once the updater has accepted it.
// An updater that does not answer is an error; nothing runs in its place.
export async function submitJob({ socketPath, kind, body, token = '' }) {
  const response = await updaterRequest({ socketPath, method: 'POST', path: `/v1/${kind}`, body, token }).catch((error) => {
    throw new Error(t(`连不上升级服务（${socketPath}）：${error.message}。先运行 ovsa start updater，再重试。`,
      `The updater is not reachable on ${socketPath}: ${error.message}. Run ovsa start updater, then try again.`));
  });
  if (response.status === 202) return response.body;
  // An updater from before the job API has no /v1/restart.
  if (response.status === 404) {
    throw new Error(t('正在运行的升级服务来自旧版本，没有任务接口；先运行 ovsa restart updater，再重试。',
      'The running updater is from an older release and takes no jobs; run ovsa restart updater, then try again.'));
  }
  throw new Error(response.body?.error || `updater returned ${response.status}`);
}

// Polls until the job has finished. A poll that fails (the updater restarting
// for a moment) is retried until the deadline.
export async function waitForJob({ socketPath, jobId, token = '', intervalMs = 1000, timeoutMs = 1_800_000 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const response = await updaterRequest({ socketPath, path: `/v1/jobs/${jobId}`, token }).catch(() => null);
    if (response?.status === 200 && jobFinished(response.body)) return response.body;
    if (Date.now() + intervalMs > deadline) {
      throw new Error(t(`等待任务 ${jobId} 超时；任务仍由升级服务继续执行。`,
        `Timed out waiting for job ${jobId}; the updater keeps working on it.`));
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Prints how a finished job ended and returns the exit code.
export function reportJob(job, { stdout, stderr }) {
  if (job.status === 'succeeded') {
    const { apps = [], skipped = [], release } = job.result ?? {};
    const restarted = apps.filter((app) => !skipped.includes(app));
    stdout.write(t(`任务 ${job.id} 完成：${restarted.join('、') || '没有进程'} 已重启并就绪${skipped.length ? `；${skipped.join('、')} 已在目标版本，未重启` : ''}（${release}）\n`,
      `Job ${job.id} succeeded: ${restarted.join(', ') || 'nothing'} restarted and ready${skipped.length ? `; ${skipped.join(', ')} already on the release, not restarted` : ''} (${release})\n`));
    return 0;
  }
  stderr.write(t(`任务 ${job.id} 失败：${job.error}\n`, `Job ${job.id} failed: ${job.error}\n`));
  return 1;
}
