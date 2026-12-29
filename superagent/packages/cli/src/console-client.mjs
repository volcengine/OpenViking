// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import http from 'node:http';
import { t } from './i18n.mjs';

// How `ovsa restart` and `ovsa upgrade` drive the console:
//   1. POST /v1/updater (blocking): the console publishes the release when
//      upgrading, and restarts itself onto `current` when it is not there yet.
//      The command waits until the console answers /ready from that release.
//   2. POST /v1/jobs: the restart or upgrade itself, answered at once with a
//      job id. The console does the work, so it survives this command and the
//      instance that ran it being restarted.
//   3. With --wait, GET /v1/jobs/<id> until the job has finished (also
//      `ovsa job <id>`).
// Both requests carry this command's pm2 control environment (`env`), the one
// it would have restarted the apps with itself: the console starts them with
// it, so secrets.env and the caller's shell count as they did in-process.

export const JOB_ID = /^[0-9a-z]+-[0-9a-f]{8}$/;

// A fresh connection for every request: a kept-alive one still reaches the
// socket inode of a console that has restarted or lost the name, and answers
// from a process nothing else can find.
function consoleRequest({ socketPath, method = 'GET', path, body = null, token = '', timeoutMs = 10_000 }) {
  const payload = body === null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath,
      path,
      method,
      agent: false,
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
          reject(new Error(`console returned invalid JSON (${response.statusCode})`));
        }
      });
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error('console request timed out')));
    request.once('error', reject);
    request.end(payload ?? undefined);
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every failure used to read "the console is not reachable", which is the same
// sentence whether no socket exists, nothing answers on one, something holds it
// without answering, or the request reached it and was refused. Name the one it
// was, so the next thing to look at is obvious.
function consoleFailure(error, socketPath) {
  const code = error?.code;
  const detail = code === 'ENOENT'
    ? t('socket 不存在，升级服务没在跑', 'the socket does not exist, so the console is not running')
    : code === 'ECONNREFUSED'
      ? t('socket 在但没人接，进程可能刚退出', 'nothing answers on the socket; the process may have just exited')
      : code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed out/i.test(String(error?.message))
        ? t('有进程占着 socket 但不响应', 'something holds the socket without answering')
        : String(error?.message ?? error);
  return t(`连不上升级服务（${socketPath}）：${detail}`, `The console is not reachable on ${socketPath}: ${detail}`);
}
const withEnv = (body, env) => (env ? { ...body, env } : body);

async function consoleStatus(socketPath) {
  const response = await consoleRequest({ socketPath, path: '/ready', timeoutMs: 1500 }).catch(() => null);
  return response?.status === 200 ? response.body : null;
}

// Whether /ready comes to answer from a process other than `oldPid` (and from
// `release`, when one is named) within the attempts.
async function newConsoleAnswers(socketPath, { oldPid, release = null }, { attempts, intervalMs }) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await sleep(intervalMs);
    const ready = await consoleStatus(socketPath);
    if (ready?.status === 'ready' && ready.pid !== oldPid && (release === null || ready.release === release)) return true;
  }
  return false;
}

// Step 1. `restartDirect` starts the console through PM2 from the installed
// release. It runs at most once, and only where no job can be running: nothing
// answers, a console from before this API answers, or a self-restart did not
// take (a restarting console takes no work).
export async function prepareConsole({
  socketPath,
  token = '',
  env = null,
  upgrade = false,
  restart = false,
  restartDirect,
  readyOptions: { attempts = 120, intervalMs = 500 } = {},
}) {
  const wait = { attempts, intervalMs };
  let lastError = null;
  const ask = (body) => consoleRequest({
    socketPath, method: 'POST', path: '/v1/updater', body: withEnv(body, env), token,
    // Publishing downloads a whole release (or runs the Windows installer).
    timeoutMs: 1_800_000,
  }).catch((error) => {
    lastError = error;
    return null;
  });
  let directed = false;
  const startDirectly = async () => {
    if (directed) return false;
    directed = true;
    await restartDirect();
    return true;
  };
  let body = { upgrade, restart };
  // What the first answer published, kept when the request is asked again.
  let first = null;
  let failure = t(`连不上升级服务（${socketPath}）`, `The console is not reachable on ${socketPath}`);
  for (let round = 0; round < 5; round += 1) {
    const response = await ask(body);
    if (!response || response.status === 404) {
      if (lastError) failure = consoleFailure(lastError, socketPath);
      if (!(await startDirectly())) break;
      // Just started from the installed release: it needs no second restart.
      body = { ...body, restart: false };
      continue;
    }
    if (response.status === 503) {
      // Another command's self-restart is under way: wait for it, and start
      // the console directly if it never comes back.
      failure = t('升级服务一直处在重启中', 'The console keeps restarting');
      if (await newConsoleAnswers(socketPath, { oldPid: response.body?.pid }, wait)) continue;
      if (!(await startDirectly())) break;
      body = { ...body, restart: false };
      continue;
    }
    if (response.status !== 200) throw new Error(response.body?.error || `console returned ${response.status}`);
    const state = first ? { ...response.body, published: first.published, version: first.version ?? response.body.version } : response.body;
    if (!response.body.restarting) return state;
    if (await newConsoleAnswers(socketPath, { oldPid: response.body.pid, release: response.body.release }, wait)) return state;
    // The scheduled restart did not take. Start it directly, then ask again
    // without publishing a second time.
    if (!(await startDirectly())) {
      throw new Error(t(`升级服务没有在 ${response.body.release} 上重新就绪`, `The console did not come back on ${response.body.release}`));
    }
    first ??= response.body;
    body = { upgrade: false, restart: false };
  }
  throw new Error(failure);
}

function succeeded(jobId, result) {
  const { apps = [], skipped = [], notified = [], runtimes = [], release } = result ?? {};
  const restarted = apps.filter((app) => !skipped.includes(app));
  const updated = runtimes.map(({ label, from, version }) => `${label} ${from} → ${version}`);
  return t(
    `任务 ${jobId} 完成：${restarted.join('、') || '没有进程'} 已就绪${skipped.length ? `；${skipped.join('、')} 已在该版本，未重启` : ''}${updated.length ? `；${updated.join('，')}` : ''}`
      + `${notified.length ? `；已通知 ${notified.join('、')} 的 owner` : ''}（${release}）\n`,
    `Job ${jobId} succeeded: ${restarted.join(', ') || 'nothing'} ready${skipped.length ? `; ${skipped.join(', ')} already on the release, not restarted` : ''}${updated.length ? `; ${updated.join(', ')}` : ''}`
      + `${notified.length ? `; told the owner of ${notified.join(', ')}` : ''} (${release})\n`);
}

// Step 3, and `ovsa job <id>`: reports a job, following it to its end with
// `wait`. Returns the exit code: 0 for a job that succeeded or is still running
// (without `wait`), 1 for one that failed.
export async function followJob({ socketPath, token = '', jobId, wait = true, stdout, stderr, intervalMs = 1000, timeoutMs = 1_800_000 }) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    const poll = await consoleRequest({ socketPath, path: `/v1/jobs/${jobId}`, token }).catch((error) => {
      lastError = error;
      return null;
    });
    if (poll?.status === 404) throw new Error(t(`升级服务没有任务 ${jobId}（它可能重启过）`, `The console has no job ${jobId} (it may have restarted)`));
    if (poll && poll.status !== 200 && !wait) throw new Error(poll.body?.error || `console returned ${poll.status}`);
    const job = poll?.status === 200 ? poll.body : null;
    if (job?.status === 'succeeded') {
      stdout.write(succeeded(jobId, job.result));
      return 0;
    }
    if (job?.status === 'failed') {
      stderr.write(t(`任务 ${jobId} 失败：${job.error}\n`, `Job ${jobId} failed: ${job.error}\n`));
      return 1;
    }
    if (!wait) {
      if (!job) throw new Error(lastError ? consoleFailure(lastError, socketPath) : t(`连不上升级服务（${socketPath}）`, `The console is not reachable on ${socketPath}`));
      stdout.write(t(`任务 ${jobId}（${job.action} ${job.target}）仍在进行，开始于 ${job.createdAt}；加 --wait 等它结束\n`,
        `Job ${jobId} (${job.action} ${job.target}) is still running, since ${job.createdAt}; add --wait to follow it\n`));
      return 0;
    }
    if (Date.now() + intervalMs > deadline) {
      throw new Error(t(`等待任务 ${jobId} 超时；升级服务仍在执行`, `Timed out waiting for job ${jobId}; the console keeps working on it`));
    }
    await sleep(intervalMs);
  }
}

// Step 2 and, with `wait`, step 3. Returns the exit code.
export async function runConsoleJob({ socketPath, token = '', env = null, body, wait = false, stdout, stderr, intervalMs = 1000, timeoutMs = 1_800_000 }) {
  const response = await consoleRequest({ socketPath, method: 'POST', path: '/v1/jobs', body: withEnv(body, env), token })
    .catch((error) => { throw new Error(consoleFailure(error, socketPath)); });
  if (response.status !== 202) throw new Error(response.body?.error || `console returned ${response.status}`);
  const { jobId } = response.body;
  if (!wait) {
    stdout.write(t(`任务 ${jobId} 已交给升级服务；用 ovsa job ${jobId} 查看结果，或加 --wait 等它结束\n`,
      `Job ${jobId} accepted by the console; ovsa job ${jobId} shows how it went, or add --wait to follow it\n`));
    return 0;
  }
  stdout.write(t(`任务 ${jobId} 已交给升级服务，等待完成…\n`, `Job ${jobId} accepted by the console; waiting for it…\n`));
  return followJob({ socketPath, token, jobId, wait: true, stdout, stderr, intervalMs, timeoutMs });
}
