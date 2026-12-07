// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OwnerNoticeInbox } from '../src/owner-notices.mjs';

const NOW = Date.parse('2026-12-07T08:00:00.000Z');

function inbox(t, { send = async () => ({ ok: true }), clock = () => NOW } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-notices-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sent = [];
  const logs = [];
  const activity = [];
  const box = new OwnerNoticeInbox({
    dir,
    actions: { notifyOwnerOf: async (ref, text, purpose) => { sent.push({ ref, text, purpose }); return send(ref); } },
    logger: { info: (event, fields) => logs.push([event, fields]), warn: (event, fields) => logs.push([event, fields]) },
    recordActivity: (notice) => activity.push(notice.id),
    clock,
  });
  const write = (name, body) => fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  return { box, dir, sent, logs, activity, write, files: () => fs.readdirSync(dir).sort() };
}

const notice = (id, extra = {}) => ({ version: 1, id, kind: 'upgrade', createdAt: new Date(NOW - 1000).toISOString(), text: `notice ${id}`, ...extra });

test('a notice the updater left goes to the owner once and is removed', async (t) => {
  const { box, sent, activity, write, files } = inbox(t);
  write('upgrade-a-00000001.json', notice('upgrade-a-00000001'));
  // Still being written by the updater: not touched.
  write('.upgrade-a-00000002.123.tmp', notice('upgrade-a-00000002'));
  await box.deliver();
  assert.deepEqual(sent, [{ ref: 'upgrade-a-00000001', text: 'notice upgrade-a-00000001', purpose: 'owner-notice:upgrade' }]);
  assert.deepEqual(activity, ['upgrade-a-00000001']);
  assert.deepEqual(files(), ['.upgrade-a-00000002.123.tmp']);
  await box.deliver();
  assert.equal(sent.length, 1);
});

test('a notice that cannot go yet waits for the next look, and is logged once', async (t) => {
  let ready = false;
  const { box, sent, logs, write, files } = inbox(t, { send: async () => (ready ? { ok: true } : { ok: false, stage: 'no-target' }) });
  write('upgrade-a-00000001.json', notice('upgrade-a-00000001'));
  await box.deliver();
  await box.deliver();
  assert.equal(sent.length, 2);
  assert.deepEqual(files(), ['upgrade-a-00000001.json']);
  assert.deepEqual(logs.filter(([event]) => event === 'owner_notice_waiting').map(([, fields]) => fields.stage), ['no-target']);
  ready = true;
  await box.deliver();
  assert.deepEqual(files(), []);
});

test('stale, broken and foreign files are dropped without a message', async (t) => {
  const { box, sent, logs, write, files } = inbox(t);
  write('old.json', notice('old', { createdAt: new Date(NOW - 2 * 86_400_000).toISOString() }));
  write('broken.json', '{"id":');
  write('bad-id.json', notice('../../escape'));
  write('empty.json', notice('empty', { text: '  ' }));
  write('notes.txt', 'not a notice');
  await box.deliver();
  assert.deepEqual(sent, []);
  assert.deepEqual(files(), ['notes.txt']);
  assert.deepEqual(logs.map(([event]) => event).sort(), ['owner_notice_expired', 'owner_notice_invalid', 'owner_notice_invalid', 'owner_notice_invalid']);
});

test('a missing directory is nothing to send; the text is capped; stop waits for a send under way', async (t) => {
  let release;
  const { box, dir, sent, write } = inbox(t, { send: () => new Promise((resolve) => { release = () => resolve({ ok: true }); }) });
  fs.rmSync(dir, { recursive: true });
  await box.deliver();
  fs.mkdirSync(dir);
  write('long.json', notice('long', { text: 'x'.repeat(5000) }));
  const look = box.deliver();
  // One look at a time: a second call shares it.
  assert.equal(box.deliver(), look);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sent[0].text.length, 2000);
  let stopped = false;
  const stopping = box.stop().then(() => { stopped = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  release();
  await stopping;
  assert.equal(fs.existsSync(path.join(dir, 'long.json')), false);
});
