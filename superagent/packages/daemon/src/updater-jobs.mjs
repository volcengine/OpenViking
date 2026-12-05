// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { markJobConsumed, unconsumedJobsFor } from '../../updater/src/jobs.mjs';
import { safeError } from './logger.mjs';

// How an agent learns what became of `ovsa restart` / `ovsa upgrade`. The
// command only posts a job to the updater; when it restarts this instance,
// the turn that ran it is cut off before any result exists. So the daemon
// reads the finished jobs that name its app from the updater's job directory
// and hands each to the agent once, as a non-chat `updater.job_finished` event
// (delivered the way a timer event is). The job that restarted this daemon
// finishes only after the daemon is ready, so the directory is read on an
// interval, not just at startup.

export const UPDATER_SOURCE = 'updater';
const CHECK_INTERVAL_MS = 15_000;

export function jobResultText(job, instanceId) {
  const lines = [`The updater finished ${job.kind} job ${job.id} (target ${job.target}): ${job.status}.`];
  if (job.result?.release) lines.push(`Release: ${[job.result.version, job.result.release].filter(Boolean).join(' ')}`);
  if (job.error) lines.push(`Error: ${String(job.error).slice(0, 600)}`);
  lines.push(`This instance (superagent-${instanceId}) may have been restarted by it, cutting off the turn that started it; continue that work from here.`);
  if (job.status === 'failed') lines.push('Tell whoever asked for it, and check `ovsa status` before trying again.');
  return lines.join('\n');
}

export function eventForJob(job, instanceId, nowMs = Date.now()) {
  return {
    protocol_version: '0.2',
    type: 'EVENT',
    connector: UPDATER_SOURCE,
    instance: UPDATER_SOURCE,
    id: `updater:${job.id}`,
    kind: 'updater.job_finished',
    occurred_at: nowMs,
    subject: { type: 'updater_job', id: job.id },
    actor: null,
    content: { title: `${job.kind} ${job.status}`, text: jobResultText(job, instanceId), attachments: [] },
    conversation: null,
    message: null,
    reply_route: null,
    data: { job: { id: job.id, kind: job.kind, target: job.target, status: job.status, apps: job.apps, finished_at: job.finishedAt } },
  };
}

export class UpdaterJobResults {
  constructor({ dir, instanceId, submitEvent, logger, intervalMs = CHECK_INTERVAL_MS }) {
    Object.assign(this, { dir, instanceId, submitEvent, logger, intervalMs, timer: null, busy: false });
  }

  // The event id is the job id, so a job handed over twice (a crash before
  // the marker is written) is dropped as a duplicate.
  async deliver() {
    if (!this.dir || this.busy) return [];
    this.busy = true;
    const delivered = [];
    try {
      for (const job of unconsumedJobsFor(this.dir, this.instanceId)) {
        try {
          await this.submitEvent(eventForJob(job, this.instanceId));
          markJobConsumed(this.dir, job.id, this.instanceId);
          delivered.push(job.id);
        } catch (error) {
          this.logger?.warn('updater_job_delivery_failed', { job: job.id, error: safeError(error) });
        }
      }
    } finally {
      this.busy = false;
    }
    return delivered;
  }

  start() {
    if (!this.dir || this.timer) return;
    void this.deliver();
    this.timer = setInterval(() => { void this.deliver(); }, this.intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
