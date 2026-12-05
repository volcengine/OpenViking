// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import http from 'node:http';
import { jobFinished } from '../../updater/src/jobs.mjs';
import { t } from './i18n.mjs';

// The CLI's side of the updater's job API. A restart or an upgrade is posted
// to the updater and answered at once with a job id (202); the updater does
// the work, so it survives this command, and the instance that ran it, being
// restarted. GET /v1/jobs/<id> says how the job is doing.

export function updaterRequest({ socketPath, method = 'GET', path, body = null, token = '', timeoutMs = 10_000 }) {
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

// The updater's /ready answer, or null when nothing answers on the endpoint.
export async function updaterStatus(socketPath, { timeoutMs = 1500 } = {}) {
  try {
    const response = await updaterRequest({ socketPath, path: '/ready', timeoutMs });
    return response.status === 200 ? response.body : null;
  } catch {
    return null;
  }
}

export function unreachableError(socketPath, cause) {
  return new Error(t(
    `连不上升级服务（${socketPath}）：${cause?.message ?? cause}。先运行 ovsa start updater（或 ovsa restart updater），再重试。`,
    `The updater is not reachable on ${socketPath}: ${cause?.message ?? cause}. Run ovsa start updater (or ovsa restart updater), then try again.`,
  ), { cause });
}

// Posts a job and returns { jobId, status, existing? } once the updater has
// accepted it. There is no other way to run it: an updater that does not
// answer is an error.
export async function submitJob({ socketPath, kind, body, token = '' }) {
  let response;
  try {
    response = await updaterRequest({ socketPath, method: 'POST', path: `/v1/${kind}`, body, token });
  } catch (error) {
    throw unreachableError(socketPath, error);
  }
  if (response.status !== 202 || typeof response.body?.jobId !== 'string') {
    // An updater from before the job API answers /v1/restart with 404.
    if (response.status === 404) {
      throw Object.assign(new Error(t('正在运行的升级服务来自旧版本，不支持重启/升级任务；先运行一次 ovsa restart updater，再重试。',
        'The running updater is from an older release and has no restart/upgrade jobs; run ovsa restart updater once, then try again.')),
      { code: 'EUPDATEROLD' });
    }
    throw new Error(response.body?.error || `updater returned ${response.status}`);
  }
  return response.body;
}

export async function fetchJob({ socketPath, jobId, token = '' }) {
  const response = await updaterRequest({ socketPath, path: `/v1/jobs/${jobId}`, token });
  if (response.status !== 200) throw new Error(response.body?.error || `updater returned ${response.status}`);
  return response.body;
}

// Polls until the job has finished. The updater may be unreachable for a
// moment (the job can outlive a hiccup), so a failed poll is retried until the
// deadline rather than reported.
export async function waitForJob({ socketPath, jobId, token = '', intervalMs = 1000, timeoutMs = 1_800_000 }) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const job = await fetchJob({ socketPath, jobId, token });
      if (jobFinished(job)) return job;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() + intervalMs > deadline) {
      throw new Error(t(`等待任务 ${jobId} 超时${lastError ? `：${lastError.message}` : ''}；任务仍由升级服务继续执行。`,
        `Timed out waiting for job ${jobId}${lastError ? `: ${lastError.message}` : ''}; the updater keeps working on it.`));
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// One line per app, then the error if the job failed. Returns the exit code.
export function reportJob(job, { stdout, stderr }) {
  for (const entry of Array.isArray(job.apps) ? job.apps : []) {
    const state = {
      restarted: t('已重启并就绪', 'restarted and ready'),
      skipped: t('已在目标版本上，未重启', 'already on the target release; not restarted'),
      failed: t(`失败：${entry.error ?? ''}`, `failed: ${entry.error ?? ''}`),
      pending: t('未执行', 'not attempted'),
    }[entry.status] ?? entry.status;
    (entry.status === 'failed' ? stderr : stdout).write(`${entry.app}: ${state}\n`);
  }
  if (job.status === 'succeeded') return 0;
  stderr.write(t(`任务 ${job.id} 失败：${job.error ?? ''}\n`, `Job ${job.id} failed: ${job.error ?? 'unknown error'}\n`));
  return 1;
}
