// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import {
  claimOwnerNotice, markJobConsumed, releaseOwnerNotice, unconsumedJobsFor, unreportedFailedJobs,
} from '../../updater/src/jobs.mjs';
import { safeError } from './logger.mjs';

// How an instance learns what became of `ovsa restart` / `ovsa upgrade`.
//
// Those commands only post a job to the updater and return; the agent that ran
// one is often the instance being restarted, so its turn is cut off before any
// result exists. The updater records every job under
// ~/.ov-superagent/updater-jobs (updater/src/jobs.mjs). Once this daemon is
// ready it reads the finished jobs that name its own app and that it has not
// shown yet, hands each to the agent as one non-chat event (source `updater`,
// kind `updater.job_finished`, delivered the way a timer event is), tells the
// owner about a failed one, and marks the job consumed for this instance.
//
// The job that restarted this daemon finishes only after the daemon answers
// /ready, and a job can fail without restarting anything (a download that
// fails), so the directory is read again on an interval, not just at startup.
//
// A failed job is reported to the owner once, by whichever daemon claims it
// first. Usually that is an instance the job names, when it consumes the job.
// When no notice has been sent two minutes after the job ended (it named only
// the Web, or the instance it named stayed down), any running daemon sends it.

export const UPDATER_SOURCE = 'updater';
const CHECK_INTERVAL_MS = 15_000;
// How long the instances a failed job names have to report it themselves.
const ORPHAN_GRACE_MS = 120_000;
const MAX_ERROR_CHARS = 600;

function appLine(entry) {
  const state = {
    restarted: 'restarted and ready',
    skipped: 'already on the target release, not restarted',
    failed: `failed${entry.error ? ` (${String(entry.error).slice(0, MAX_ERROR_CHARS)})` : ''}`,
    pending: 'not attempted',
  }[entry.status] ?? String(entry.status);
  return `${entry.app}: ${state}`;
}

export function jobResultText(job, instanceId) {
  const app = `superagent-${instanceId}`;
  const own = job.apps.find((entry) => entry.app === app);
  const what = job.kind === 'upgrade' ? 'ovsa upgrade' : 'ovsa restart';
  const lines = [
    `The updater finished ${job.kind} job ${job.id} (${what}): ${job.status}.`,
    `Apps: ${job.apps.map(appLine).join('; ')}.`,
  ];
  if (job.kind === 'upgrade' && job.result?.release) {
    lines.push(`Release: ${job.result.version ? `${job.result.version} ` : ''}(${job.result.release}).`);
  }
  if (job.error) lines.push(`Error: ${String(job.error).slice(0, MAX_ERROR_CHARS)}`);
  lines.push(own?.status === 'restarted'
    ? `This instance (${app}) was restarted by this job; a turn that was running then was cut off. If you started this ${job.kind} as part of some work, continue that work from here.`
    : `This instance (${app}) was not restarted by this job.`);
  lines.push(job.status === 'failed'
    ? 'The owner is notified of the failure separately. Check `ovsa status` before trying again.'
    : 'No message is needed unless someone is waiting for this result.');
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
    content: {
      title: `${job.kind} ${job.status}`,
      text: jobResultText(job, instanceId),
      attachments: [],
    },
    conversation: null,
    message: null,
    reply_route: null,
    data: {
      job: {
        id: job.id,
        kind: job.kind,
        target: job.target ?? null,
        status: job.status,
        error: job.error ? String(job.error).slice(0, MAX_ERROR_CHARS) : null,
        apps: job.apps.map((entry) => ({
          app: entry.app,
          status: entry.status,
          error: entry.error ? String(entry.error).slice(0, MAX_ERROR_CHARS) : null,
        })),
        finished_at: job.finishedAt ?? null,
      },
    },
  };
}

export function ownerFailureText(job) {
  const failed = job.apps.filter((entry) => entry.status === 'failed').map((entry) => entry.app);
  return [
    `${job.kind === 'upgrade' ? '升级' : '重启'}任务 ${job.id} 失败。`,
    failed.length > 0 ? `没有起来的进程：${failed.join('、')}` : null,
    `原因：${String(job.error ?? 'unknown').slice(0, MAX_ERROR_CHARS)}`,
    '可运行 ovsa status 查看各进程状态。',
  ].filter(Boolean).join('\n');
}

export class UpdaterJobResults {
  constructor({
    dir,
    instanceId,
    submitEvent,
    notifyOwner = async () => ({ ok: false }),
    logger,
    intervalMs = CHECK_INTERVAL_MS,
    orphanGraceMs = ORPHAN_GRACE_MS,
    clock = () => Date.now(),
  }) {
    this.orphanGraceMs = orphanGraceMs;
    // Failed jobs whose owner notice this daemon could not send.
    this.unsendable = new Set();
    this.dir = dir;
    this.instanceId = instanceId;
    this.submitEvent = submitEvent;
    this.notifyOwner = notifyOwner;
    this.logger = logger;
    this.intervalMs = intervalMs;
    this.clock = clock;
    this.timer = null;
    this.busy = false;
  }

  // Hands every finished, not yet consumed job of this instance to the agent.
  // The event id is the job id, so a job delivered twice (a crash before the
  // marker is written) is dropped as a duplicate by the store.
  async deliver() {
    if (!this.dir || this.busy) return [];
    this.busy = true;
    const delivered = [];
    try {
      for (const job of unconsumedJobsFor(this.dir, this.instanceId)) {
        try {
          await this.submitEvent(eventForJob(job, this.instanceId, this.clock()));
          if (job.status === 'failed') await this.reportFailure(job);
          markJobConsumed(this.dir, job.id, this.instanceId);
          delivered.push(job.id);
          this.logger?.info('updater_job_delivered', { job: job.id, kind: job.kind, status: job.status });
        } catch (error) {
          this.logger?.warn('updater_job_delivery_failed', { job: job.id, error: safeError(error) });
        }
      }
      // Failures no named instance was there to report.
      for (const job of unreportedFailedJobs(this.dir, { now: this.clock(), graceMs: this.orphanGraceMs })) {
        if (this.unsendable.has(job.id)) continue;
        try {
          if (await this.reportFailure(job)) this.logger?.info('updater_job_failure_reported', { job: job.id, kind: job.kind });
        } catch (error) {
          this.logger?.warn('updater_job_delivery_failed', { job: job.id, error: safeError(error) });
        }
      }
    } finally {
      this.busy = false;
    }
    return delivered;
  }

  // Tells the owner about a failed job unless another daemon already has.
  // Resolves to whether this daemon sent the notice.
  async reportFailure(job) {
    if (!claimOwnerNotice(this.dir, job.id)) return false;
    let sent;
    try {
      sent = await this.notifyOwner(
        { connectorInstance: UPDATER_SOURCE, eventId: `updater:${job.id}` },
        ownerFailureText(job),
        'updater-job-failed',
      );
    } catch (error) {
      sent = { ok: false, stage: 'send', error };
    }
    if (sent?.ok) return true;
    // This instance cannot reach an owner: let another one try, and do not ask
    // again here.
    releaseOwnerNotice(this.dir, job.id);
    this.unsendable.add(job.id);
    this.logger?.warn('updater_job_owner_notice_failed', { job: job.id, stage: sent?.stage });
    return false;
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
