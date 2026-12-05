// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createJob, finishJob } from '../../updater/src/jobs.mjs';
import { getConfig } from '../src/config.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { formatInboundLine } from '../src/runtime-input.mjs';
import { UpdaterJobResults, eventForJob } from '../src/updater-jobs.mjs';
import { startMockEnv } from './mock-env.mjs';

function jobsDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-daemon-jobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const job = (dir, { kind = 'restart', target = 'work', apps = ['superagent-work'], at = Date.now() }) => createJob(dir, { kind, target, apps }, at);

test('the finished jobs of this instance are handed to the agent, once each', async (t) => {
  const dir = jobsDir(t);
  const restarted = finishJob(dir, job(dir, {}), { result: { apps: ['superagent-work'], skipped: [] } });
  const failed = finishJob(dir, job(dir, { kind: 'upgrade', target: 'all', apps: ['superagent-work', 'superagent-other'], at: Date.now() + 1 }),
    { error: 'daemon did not become ready' });
  // Not this instance's, and not finished: neither is shown.
  finishJob(dir, job(dir, { target: 'other', apps: ['superagent-other'], at: Date.now() + 2 }), {});
  const running = job(dir, { at: Date.now() + 3 });

  const events = [];
  const results = new UpdaterJobResults({ dir, instanceId: 'work', submitEvent: (event) => { events.push(event); } });
  assert.deepEqual(await results.deliver(), [restarted.id, failed.id]);
  assert.deepEqual(events.map((event) => [event.id, event.kind, event.data.job.status]), [
    [`updater:${restarted.id}`, 'updater.job_finished', 'succeeded'],
    [`updater:${failed.id}`, 'updater.job_finished', 'failed'],
  ]);
  assert.match(events[1].content.text, /Error: daemon did not become ready/);

  // Consumed: a second look, or the next daemon start, shows nothing again.
  assert.deepEqual(await results.deliver(), []);
  // The job that was still running is shown when it finishes (the job that
  // restarts a daemon ends only after that daemon is ready).
  finishJob(dir, running, {});
  assert.deepEqual(await results.deliver(), [running.id]);
  // The other instance still gets its own copy of the jobs that name it.
  const other = new UpdaterJobResults({ dir, instanceId: 'other', submitEvent: () => {} });
  assert.equal((await other.deliver()).length, 2);
});

test('a job that could not be handed over stays unconsumed for the next look', async (t) => {
  const dir = jobsDir(t);
  const pending = finishJob(dir, job(dir, {}), {});
  let fail = true;
  const results = new UpdaterJobResults({
    dir, instanceId: 'work',
    submitEvent: () => { if (fail) throw new Error('store is closed'); },
  });
  assert.deepEqual(await results.deliver(), []);
  fail = false;
  assert.deepEqual(await results.deliver(), [pending.id]);
  // No jobs directory configured (a daemon started by hand): nothing is read.
  assert.deepEqual(await new UpdaterJobResults({ dir: null, instanceId: 'work', submitEvent: () => { throw new Error('unused'); } }).deliver(), []);
});

test('the job event is a valid non-chat Connector event, and `updater` is a reserved source', (t) => {
  const dir = jobsDir(t);
  const finished = finishJob(dir, job(dir, { kind: 'upgrade' }), {});
  const event = normalizeEvent(eventForJob(finished, 'work', 1_800_000_000_000));
  assert.equal(event.source, 'updater');
  assert.equal(event.conversationKey, null);
  assert.equal(event.replyRoute, null);
  const line = formatInboundLine(event);
  assert.match(line, new RegExp(`^\\[source=updater kind=updater\\.job_finished event=updater:${finished.id} subject=updater_job:${finished.id} `));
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
  const finished = finishJob(dir, job(dir, {}), {});
  const env = await startMockEnv({ config: { updaterJobsDir: dir, instanceId: 'work' } });
  t.after(() => env.stop());
  await env.waitForCodexInput(new RegExp(`kind=updater\\.job_finished event=updater:${finished.id}`));
  await env.waitFor(() => fs.existsSync(path.join(dir, `${finished.id}.consumed.work`)));
  const shown = env.codexInput().filter((entry) => entry.text.includes(`updater:${finished.id}`));
  assert.match(shown[0].text, /restart job .*: succeeded/);
});
