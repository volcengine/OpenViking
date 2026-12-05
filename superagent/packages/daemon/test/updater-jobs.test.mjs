// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJob, updateJob } from '../../updater/src/jobs.mjs';
import { getConfig } from '../src/config.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { formatInboundLine } from '../src/runtime-input.mjs';
import { UpdaterJobResults, eventForJob, ownerFailureText } from '../src/updater-jobs.mjs';
import { startMockEnv } from './mock-env.mjs';

function jobsDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-daemon-jobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function finish(dir, job, status, { error = null, apps } = {}) {
  return updateJob(dir, job, {
    status, error, finishedAt: new Date().toISOString(),
    apps: apps ?? job.apps.map((entry) => ({ ...entry, status: status === 'succeeded' ? 'restarted' : 'failed', error })),
  });
}

test('a finished job of this instance is handed to the agent once, and a failure also reaches the owner', async (t) => {
  const dir = jobsDir(t);
  const restarted = finish(dir, createJob(dir, { kind: 'restart', target: 'work', apps: ['superagent-work'], requestId: 'a' }), 'succeeded');
  const failed = finish(dir, createJob(dir, { kind: 'upgrade', target: 'all', apps: ['superagent-work', 'superagent-other'], requestId: 'b' }, Date.now() + 1),
    'failed', { error: 'daemon did not become ready' });
  // Not this instance's, and not finished: neither is shown.
  finish(dir, createJob(dir, { kind: 'restart', target: 'other', apps: ['superagent-other'], requestId: 'c' }, Date.now() + 2), 'succeeded');
  const running = createJob(dir, { kind: 'restart', target: 'work', apps: ['superagent-work'], requestId: 'd' }, Date.now() + 3);

  const events = [];
  const notices = [];
  const results = new UpdaterJobResults({
    dir, instanceId: 'work',
    submitEvent: (event) => { events.push(event); },
    notifyOwner: async (event, text, purpose) => { notices.push({ event, text, purpose }); return { ok: true }; },
  });
  assert.deepEqual(await results.deliver(), [restarted.id, failed.id]);
  assert.deepEqual(events.map((event) => [event.id, event.kind, event.data.job.status]), [
    [`updater:${restarted.id}`, 'updater.job_finished', 'succeeded'],
    [`updater:${failed.id}`, 'updater.job_finished', 'failed'],
  ]);
  assert.match(events[0].content.text, /superagent-work: restarted and ready/);
  assert.match(events[0].content.text, /was restarted by this job/);
  assert.match(events[1].content.text, /Error: daemon did not become ready/);
  // Only the failure is the owner's business.
  assert.deepEqual(notices.map(({ event, purpose }) => [event.eventId, purpose]), [[`updater:${failed.id}`, 'updater-job-failed']]);
  assert.equal(notices[0].text, ownerFailureText(failed));
  assert.match(notices[0].text, /superagent-work、superagent-other/);

  // Consumed: a second look, or the next daemon start, shows nothing again.
  assert.deepEqual(await results.deliver(), []);
  assert.equal(events.length, 2);
  // The job that was still running is shown when it finishes (the job that
  // restarts a daemon ends only after that daemon is ready).
  finish(dir, running, 'succeeded');
  assert.deepEqual(await results.deliver(), [running.id]);
  // The other instance still gets its own copy.
  const other = new UpdaterJobResults({ dir, instanceId: 'other', submitEvent: () => {} });
  assert.equal((await other.deliver()).length, 2);
});

test('a failed job reaches the owner once, from a named instance or, after two minutes, from any running one', async (t) => {
  const dir = jobsDir(t);
  const daemon = (instanceId, notices, ok = true) => new UpdaterJobResults({
    dir, instanceId, submitEvent: () => {},
    notifyOwner: async (event, text) => { notices.push(text); return ok ? { ok: true } : { ok: false, stage: 'no-target' }; },
    clock: () => now,
  });
  let now = Date.now();
  const work = [];
  const other = [];
  // Both instances are named: whichever looks first tells the owner, the other does not repeat it.
  finish(dir, createJob(dir, { kind: 'restart', target: 'all', apps: ['superagent-work', 'superagent-other'], requestId: 'both' }), 'failed', { error: 'boom' });
  await daemon('work', work).deliver();
  await daemon('other', other).deliver();
  assert.deepEqual([work.length, other.length], [1, 0]);

  // Only the Web is named: no instance consumes it, so nobody reports it at first...
  const web = finish(dir, createJob(dir, { kind: 'restart', target: 'web', apps: ['superagent-web'], requestId: 'web' }, now + 1), 'failed', { error: 'web cannot start' });
  // ...and a named instance that is down cannot report its own failure either.
  finish(dir, createJob(dir, { kind: 'restart', target: 'down', apps: ['superagent-down'], requestId: 'down' }, now + 2), 'failed', { error: 'down stays down' });
  const workDaemon = daemon('work', work);
  const otherDaemon = daemon('other', other);
  await workDaemon.deliver();
  await otherDaemon.deliver();
  assert.deepEqual([work.length, other.length], [1, 0], 'not before the grace period is over');
  now += 121_000;
  await otherDaemon.deliver();
  await workDaemon.deliver();
  assert.deepEqual([work.length, other.length], [1, 2], 'the first daemon to look reports both, once');
  assert.equal(other[0], ownerFailureText(web));
  assert.match(other[1], /superagent-down/);

  // A daemon that cannot reach an owner leaves the notice to one that can, and does not keep trying.
  now += 1;
  finish(dir, createJob(dir, { kind: 'restart', target: 'web', apps: ['superagent-web'], requestId: 'web-2' }, now), 'failed', { error: 'again' });
  now += 121_000;
  const mute = [];
  const muteDaemon = daemon('mute', mute, false);
  await muteDaemon.deliver();
  await muteDaemon.deliver();
  assert.equal(mute.length, 1);
  await workDaemon.deliver();
  assert.equal(work.length, 2);

  // An old failure is not news to a daemon that starts a day later.
  now += 1;
  finish(dir, createJob(dir, { kind: 'restart', target: 'web', apps: ['superagent-web'], requestId: 'web-3' }, now), 'failed', { error: 'long ago' });
  now += 2 * 86_400_000;
  await workDaemon.deliver();
  assert.equal(work.length, 2);
});

test('a job that could not be handed over stays unconsumed for the next look', async (t) => {
  const dir = jobsDir(t);
  const job = finish(dir, createJob(dir, { kind: 'restart', target: 'work', apps: ['superagent-work'], requestId: 'a' }), 'succeeded');
  let fail = true;
  const results = new UpdaterJobResults({
    dir, instanceId: 'work',
    submitEvent: () => { if (fail) throw new Error('store is closed'); },
  });
  assert.deepEqual(await results.deliver(), []);
  fail = false;
  assert.deepEqual(await results.deliver(), [job.id]);
  // No jobs directory configured (a daemon started by hand): nothing is read.
  assert.deepEqual(await new UpdaterJobResults({ dir: null, instanceId: 'work', submitEvent: () => { throw new Error('unused'); } }).deliver(), []);
});

test('the job event is a valid non-chat Connector event, and `updater` is a reserved source', (t) => {
  const dir = jobsDir(t);
  const job = finish(dir, createJob(dir, { kind: 'upgrade', target: 'work', apps: ['superagent-work'], requestId: 'a' }), 'succeeded');
  const event = normalizeEvent(eventForJob(job, 'work', 1_800_000_000_000));
  assert.equal(event.source, 'updater');
  assert.equal(event.conversationKey, null);
  assert.equal(event.replyRoute, null);
  const line = formatInboundLine(event);
  assert.match(line, new RegExp(`^\\[source=updater kind=updater\\.job_finished event=updater:${job.id} subject=updater_job:${job.id} `));
  assert.match(line, /The updater finished upgrade job/);

  const previous = process.env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON;
    else process.env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON = previous;
  });
  process.env.OV_SUPERAGENT_EXTERNAL_CONNECTORS_JSON = JSON.stringify([{ id: 'updater', command: '/bin/true' }]);
  assert.throws(() => getConfig(), /id is reserved/);
});

test('a daemon that comes back is told about the job that restarted it', async (t) => {
  const dir = jobsDir(t);
  const job = finish(dir, createJob(dir, { kind: 'restart', target: 'work', apps: ['superagent-work'], requestId: 'self' }), 'succeeded');
  const env = await startMockEnv({ config: { updaterJobsDir: dir, instanceId: 'work' } });
  t.after(() => env.stop());
  await env.waitForCodexInput(new RegExp(`kind=updater\\.job_finished event=updater:${job.id}`));
  await env.waitFor(() => fs.existsSync(path.join(dir, `${job.id}.consumed.work`)));
  const shown = env.codexInput().filter((entry) => entry.text.includes(`updater:${job.id}`));
  assert.match(shown[0].text, /restart job .* \(ovsa restart\): succeeded/);
});
