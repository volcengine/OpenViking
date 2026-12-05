// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { homeDir as platformHomeDir } from '../../daemon/src/platform/index.mjs';

// The updater's restart and upgrade jobs, one JSON file each under
// ~/.ov-superagent/updater-jobs. A request returns its job id at once and the
// work goes on in the updater, so the caller may be the very instance being
// restarted: whoever asks later (`GET /v1/jobs/<id>`, or the restarted daemon
// reading this directory) finds how it ended.
//
// Only the updater writes <id>.json. A daemon that has shown a finished job to
// its agent leaves an empty <id>.consumed.<instance> next to it, and the one
// that told the owner about a failed job an empty <id>.owner-notified, so two
// instances never rewrite the same file.

export const JOB_KINDS = Object.freeze(['restart', 'upgrade']);
const FINISHED = new Set(['succeeded', 'failed']);
const JOB_ID = /^[0-9a-z]{6,12}-[0-9a-f]{8}$/;
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const INSTANCE_ID = /^[a-z][a-z0-9-]{0,31}$/;
// Finished jobs kept on disk; older ones go when a new job is created.
const KEPT_JOBS = 100;

export function defaultJobsDir(env = process.env, homeDir = platformHomeDir(env) || os.homedir()) {
  return env.OV_SUPERAGENT_UPDATER_JOBS_DIR || path.join(homeDir, '.ov-superagent', 'updater-jobs');
}

export function isJobId(value) {
  return typeof value === 'string' && JOB_ID.test(value);
}

export function assertRequestId(value) {
  if (typeof value !== 'string' || !REQUEST_ID.test(value)) {
    throw new Error('requestId must be 1-128 characters of letters, digits, ".", "_", ":" or "-"');
  }
  return value;
}

export function newRequestId() {
  return `req-${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;
}

export function jobFinished(job) {
  return FINISHED.has(job?.status);
}

function jobPath(dir, id) {
  return path.join(dir, `${id}.json`);
}

export function writeJob(dir, job) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = jobPath(dir, job.id);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(job, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, target);
  return job;
}

export function readJob(dir, id) {
  if (!isJobId(id)) return null;
  try {
    const job = JSON.parse(fs.readFileSync(jobPath(dir, id), 'utf8'));
    return job?.id === id ? job : null;
  } catch {
    return null;
  }
}

// Oldest first: an id starts with its creation time.
export function listJobs(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .filter((name) => name.endsWith('.json') && isJobId(name.slice(0, -5)))
    .sort()
    .map((name) => readJob(dir, name.slice(0, -5)))
    .filter(Boolean);
}

export function findJobByRequestId(dir, requestId) {
  return listJobs(dir).find((job) => job.requestId === requestId) ?? null;
}

function removeJob(dir, id) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch {}
  for (const name of names) {
    if (name === `${id}.json` || name.startsWith(`${id}.consumed.`) || name === `${id}.owner-notified`) fs.rmSync(path.join(dir, name), { force: true });
  }
}

export function createJob(dir, { kind, target = null, apps = [], requestId, request = {} }, now = Date.now()) {
  if (!JOB_KINDS.includes(kind)) throw new Error(`unknown job kind: ${kind}`);
  const finished = listJobs(dir).filter(jobFinished);
  for (const old of finished.slice(0, Math.max(0, finished.length - KEPT_JOBS + 1))) removeJob(dir, old.id);
  const time = new Date(now).toISOString();
  return writeJob(dir, {
    id: `${now.toString(36).padStart(9, '0')}-${randomBytes(4).toString('hex')}`,
    kind,
    target,
    requestId,
    request,
    status: 'queued',
    error: null,
    createdAt: time,
    updatedAt: time,
    startedAt: null,
    finishedAt: null,
    // One entry per app the job means to touch: pending, restarted, skipped or failed.
    apps: apps.map((app) => ({ app, status: 'pending', error: null })),
    result: null,
  });
}

export function updateJob(dir, job, changes, now = Date.now()) {
  Object.assign(job, changes, { updatedAt: new Date(now).toISOString() });
  return writeJob(dir, job);
}

export function recordAppResult(dir, job, { app, status, error = null }) {
  const entry = job.apps.find((item) => item.app === app);
  if (entry) Object.assign(entry, { status, error });
  else job.apps.push({ app, status, error });
  return updateJob(dir, job, {});
}

// A job still queued or running when the updater starts belonged to a process
// that is gone: nothing will finish it, so say so instead of leaving it open.
export function failInterruptedJobs(dir, now = Date.now()) {
  const interrupted = listJobs(dir).filter((job) => !jobFinished(job));
  for (const job of interrupted) {
    updateJob(dir, job, {
      status: 'failed',
      error: 'the updater stopped before this job finished; check `ovsa status` and run it again',
      finishedAt: new Date(now).toISOString(),
    }, now);
  }
  return interrupted;
}

function consumedPath(dir, id, instanceId) {
  return path.join(dir, `${id}.consumed.${instanceId}`);
}

// Finished jobs that touched (or meant to touch) `instanceId` and that its
// daemon has not shown to the agent yet.
export function unconsumedJobsFor(dir, instanceId) {
  if (!INSTANCE_ID.test(String(instanceId))) return [];
  const app = `superagent-${instanceId}`;
  return listJobs(dir).filter((job) => jobFinished(job)
    && Array.isArray(job.apps) && job.apps.some((entry) => entry?.app === app)
    && !fs.existsSync(consumedPath(dir, job.id, instanceId)));
}

export function markJobConsumed(dir, id, instanceId) {
  if (!isJobId(id) || !INSTANCE_ID.test(String(instanceId))) throw new Error('invalid job or instance id');
  fs.writeFileSync(consumedPath(dir, id, instanceId), '', { mode: 0o600 });
}

function ownerNoticePath(dir, id) {
  return path.join(dir, `${id}.owner-notified`);
}

// One owner notice per failed job, whoever sends it. A daemon claims the job
// (<id>.owner-notified, created exclusively) before it notifies, so several
// instances that all see the failure do not all report it.
export function claimOwnerNotice(dir, id) {
  if (!isJobId(id)) return false;
  try {
    fs.writeFileSync(ownerNoticePath(dir, id), '', { mode: 0o600, flag: 'wx' });
    return true;
  } catch (error) {
    if (error?.code === 'EEXIST') return false;
    throw error;
  }
}

// Gives the claim back when the notice could not be sent, so that another
// instance (with a reachable owner) may still send it.
export function releaseOwnerNotice(dir, id) {
  if (isJobId(id)) fs.rmSync(ownerNoticePath(dir, id), { force: true });
}

// Failed jobs whose owner notice nobody has sent `graceMs` after they ended.
// The instances a job names report it when they consume it; this is for the
// jobs they could not: one that named only the Web, or an instance that stayed
// down. Any running daemon may report these. Failures older than `maxAgeMs`
// are history, not news.
export function unreportedFailedJobs(dir, { now = Date.now(), graceMs = 120_000, maxAgeMs = 86_400_000 } = {}) {
  return listJobs(dir).filter((job) => {
    if (job.status !== 'failed') return false;
    const finishedAt = Date.parse(job.finishedAt ?? '');
    if (!Number.isFinite(finishedAt) || now - finishedAt < graceMs || now - finishedAt > maxAgeMs) return false;
    return !fs.existsSync(ownerNoticePath(dir, job.id));
  });
}
