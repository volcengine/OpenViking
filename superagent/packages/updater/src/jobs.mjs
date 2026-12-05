// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homeDir as platformHomeDir } from '../../daemon/src/platform/index.mjs';

// The updater's restart and upgrade jobs, one JSON file each under
// ~/.ov-superagent/updater-jobs. A request gets its job id at once and the work
// goes on in the updater, so the caller may be the very instance being
// restarted. Only the updater writes <id>.json; a daemon that has shown a
// finished job to its agent leaves an empty <id>.consumed.<instance> beside it.

const JOB_ID = /^[0-9a-z]{9}-[0-9a-f]{8}$/;
const INSTANCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
const KEPT_JOBS = 100;

export function defaultJobsDir(env = process.env, homeDir = platformHomeDir(env) || os.homedir()) {
  return env.OV_SUPERAGENT_UPDATER_JOBS_DIR || path.join(homeDir, '.ov-superagent', 'updater-jobs');
}

export function jobFinished(job) {
  return job?.status === 'succeeded' || job?.status === 'failed';
}

function writeJob(dir, job) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, `${job.id}.json`);
  fs.writeFileSync(`${target}.tmp`, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${target}.tmp`, target);
  return job;
}

export function readJob(dir, id) {
  if (!JOB_ID.test(String(id))) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

// Oldest first: an id starts with its creation time.
export function listJobs(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((name) => JOB_ID.test(name.slice(0, -5)) && name.endsWith('.json')).sort()
    .map((name) => readJob(dir, name.slice(0, -5))).filter(Boolean);
}

// `apps` are the PM2 apps the job means to touch, so an instance can tell the
// jobs about it from the others even when one failed before reaching it.
export function createJob(dir, { kind, target, apps, request = {} }, now = Date.now()) {
  const finished = listJobs(dir).filter(jobFinished);
  for (const old of finished.slice(0, Math.max(0, finished.length - KEPT_JOBS + 1))) {
    for (const name of fs.readdirSync(dir)) if (name.startsWith(`${old.id}.`)) fs.rmSync(path.join(dir, name), { force: true });
  }
  return writeJob(dir, {
    id: `${now.toString(36).padStart(9, '0')}-${randomBytes(4).toString('hex')}`,
    kind,
    target,
    request,
    apps,
    status: 'running',
    error: null,
    result: null,
    createdAt: new Date(now).toISOString(),
    finishedAt: null,
  });
}

export function finishJob(dir, job, { error = null, result = null }, now = Date.now()) {
  return writeJob(dir, Object.assign(job, {
    status: error ? 'failed' : 'succeeded',
    error: error ? String(error.message || error) : null,
    result,
    finishedAt: new Date(now).toISOString(),
  }));
}

// A job still running when the updater starts belonged to a process that is
// gone: nothing will finish it, so say so instead of leaving it open.
export function failInterruptedJobs(dir) {
  for (const job of listJobs(dir).filter((item) => !jobFinished(item))) {
    finishJob(dir, job, { error: 'the updater stopped before this job finished; check `ovsa status` and run it again' });
  }
}

// Finished jobs that name `instanceId`'s app and that its daemon has not shown yet.
export function unconsumedJobsFor(dir, instanceId) {
  if (!INSTANCE_ID.test(String(instanceId))) return [];
  const app = `superagent-${instanceId}`;
  return listJobs(dir).filter((job) => jobFinished(job) && job.apps?.includes(app)
    && !fs.existsSync(path.join(dir, `${job.id}.consumed.${instanceId}`)));
}

export function markJobConsumed(dir, id, instanceId) {
  if (!JOB_ID.test(String(id)) || !INSTANCE_ID.test(String(instanceId))) throw new Error('invalid job or instance id');
  fs.writeFileSync(path.join(dir, `${id}.consumed.${instanceId}`), '', { mode: 0o600 });
}
