// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { MeetingWatch } from '../src/meeting/watch.mjs';
import { TaskManager } from '../src/tasks.mjs';
import { MessageInbox } from '../src/inbox.mjs';
function fixture(t, { archive = true } = {}) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
  const logger = { info() {}, warn() {}, error() {} };
  const store = new Store(path.join(workspace, 'state.db'), logger);
  const db = store.db;
  const turns = [], alerts = [], writes = [];
  const inbox = new MessageInbox({ db, runtime: { snapshot: () => ({ work: { turnInProgress: true } }) } });
  const tasks = new TaskManager({ db, config: { workspace }, logger, inbox, lineFor: () => 'watch',
    executor: { start({ prompt }) {
      const { promise, resolve } = Promise.withResolvers();
      turns.push({ prompt, resolve });
      return { done: promise, stop: () => resolve({}) };
    } } });
  t.after(() => { tasks.shutdown(); inbox.stop(); store.close(); fs.rmSync(workspace, { recursive: true, force: true }); });
  const mid = '734000000000000001';
  const opts = { store: store.meetings, tasks, logger, runtime: { submit(events) { alerts.push(events); return { accepted: true }; } },
    archive: { folder: id => 'private/' + id, write: async (...args) => writes.push(args) } };
  const w = tasks.meetingWatch = new MeetingWatch(opts);
  store.meetings.ensureMeetingSession(mid, { meetingNumber: '123456789' });
  w.validate(mid);
  const row = { kind: 'message.created', seq: 1, event_id: 'e', connector_instance: 'lark', source: 'lark', scope_key: 'dm',
    chat_id: 'dm', thread_id: null, message_id: 'm', chat_type: 'p2p', sender_id: 'ou_owner123456', content: 'watch' };
  tasks.create({ rows: [row], title: 'watch', runtime: 'pi', meetingWatch: { mid, names: ['Projector'], archive } });
  function event(content, key = 'k', id = mid) {
    store.meetings.ingestMeetingEvent({ meetingId: id, eventKey: key, eventType: 'activity', activityType: 'transcript',
      payload: { transcript_received_items: [{ content, sentence_id: key }] } });
    store.meetings.commitMeetingInboxBatch(id, store.meetings.pendingMeetingEvents(id));
    return w.capture(id);
  }
  return { w, opts, db, tasks, turns, alerts, writes, event, mid, row };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

it('parks and resumes same worker, retains revisions and archives after restart', async t => {
  const { w, opts, db, tasks, turns, alerts, writes, event, mid } = fixture(t, { archive: true });
  assert.match(turns[0].prompt, /meeting_live/);
  assert.match(turns[0].prompt, /Archive to OpenViking is enabled/);
  assert.equal(event('other', 'z', '99'), false);
  assert.equal(event('Friday'), true);
  assert.equal(w.read('t1', {}, true).items.length, 1);
  tasks.report('t1', { state: 'progress', summary: 'tentative' });
  turns[0].resolve({});
  await settle();
  assert.equal(tasks.get('t1').status, 'waiting');
  assert.equal(db.prepare('SELECT count(*) n FROM task_report_deliveries').get().n, 0);
  event('Projector, Monday?');
  const restart = tasks.meetingWatch = new MeetingWatch(opts);
  restart.tick();
  await restart.writing;
  assert.equal(turns.length, 2);
  assert.equal(alerts.length, 1);
  assert.doesNotMatch(JSON.stringify(alerts), /Monday/);
  assert.match(alerts[0][0].text, /meeting_alert_ack/);
  restart.notify();
  assert.equal(alerts.length, 1);
  const page = restart.read('t1', {}, true);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].revision, true);
  assert.equal(page.summary, 'tentative');
  assert.equal(restart.ack('t1', page.through), 1);
  assert.equal(restart.read('t1', { query: 'Friday' }).items.length, 1);
  opts.store.finishMeeting(mid);
  assert.equal(restart.read('t1', {}, true).ended, false);
  tasks.report('t1', { state: 'progress', summary: 'corrected' });
  turns[1].resolve({});
  await settle();
  restart.tick();
  await restart.writing;
  assert.ok(restart.read('t1', {}, true).ended);
  tasks.report('t1', { state: 'done', draft: 'AI minutes' });
  turns[2].resolve({});
  await settle();
  assert.equal(tasks.get('t1').status, 'done');
  for (let i = 0; i < 6; i++) await restart.exportOne();
  assert.deepEqual(writes.map(([uri]) => uri), [`private/${mid}/live/minutes.md`, `private/${mid}/live/events.md`]);
  assert.ok(!JSON.stringify(writes).includes('tentative'));
  assert.ok(writes.some(([, body]) => body.includes('Monday')));
  assert.ok(!JSON.stringify(writes).includes('other'));
});

it('retries failed archive writes and preserves active read cursors', async t => {
  const { w, db, event, mid, opts, writes } = fixture(t, { archive: true });
  event('content');
  const page = w.read('t1', {}, true);
  assert.equal(w.get('t1').cursor, 0);
  w.checkpoint('t1', { state: 'progress', summary: 'summary' });
  assert.equal(w.get('t1').cursor, page.through);
  await w.exportOne();
  assert.equal(writes.length, 0);
  opts.store.finishMeeting(mid);
  w.read('t1', {}, true);
  w.checkpoint('t1', { state: 'done', draft: 'minutes' });
  const saved = w.archive.write;
  w.archive.write = async () => { throw new Error('offline'); };
  await w.exportOne();
  assert.equal(db.prepare('SELECT count(*) n FROM meeting_exports WHERE retry>0').get().n, 1);
  db.exec('UPDATE meeting_exports SET retry=0');
  w.archive.write = saved;
  const restarted = new MeetingWatch(opts);
  await restarted.exportOne();
  await restarted.exportOne();
  assert.equal(writes.length, 2);
  assert.equal(db.prepare('SELECT count(*) n FROM meeting_exports').get().n, 0);
});

it('polls once per meeting, backs off, consumes pages without advancing through empty time and stops on end', async t => {
  const { MeetingAdapter } = await import('../src/meeting/adapter.mjs');
  const { opts, mid } = fixture(t);
  let now = Date.now();
  const calls = [];
  const first = Promise.withResolvers();
  opts.store.updateMeetingProgress(mid, { pageToken: 'saved' });
  const adapter = new MeetingAdapter({ store: opts.store, logger: opts.logger, now: () => now,
    lark: { async listMeetingEvents(req) {
      calls.push(req);
      if (calls.length === 1) return first.promise;
      if (calls.length === 2) return { data: { events: [{ event_time: 1700000000, event_type: 'transcript', text: 'first' }], page_token: 'next', has_more: true } };
      if (calls.length === 3) return { data: { events: [{ event_time: 1700000100, event_type: 'transcript', text: 'second' }] } };
      return { data: { events: [] } };
    } } });
  adapter.poll(opts.store.meetingSessionById(mid)); adapter.poll(opts.store.meetingSessionById(mid));
  assert.equal(calls.length, 1);
  first.reject(new Error('offline'));
  await adapter.pulls.get(mid);
  now += 20000; adapter.poll(opts.store.meetingSessionById(mid));
  assert.equal(calls.length, 1);
  now += 20000; adapter.poll(opts.store.meetingSessionById(mid));
  await adapter.pulls.get(mid);
  assert.equal(calls[1].pageToken, 'saved');
  assert.equal(calls[2].pageToken, 'next');
  assert.equal(opts.store.meetingSessionById(mid).pageToken, null);
  assert.equal(opts.store.meetingSessionById(mid).lastEventAtMs, 1700000100000);
  now += 20000; adapter.poll(opts.store.meetingSessionById(mid));
  await adapter.pulls.get(mid);
  assert.equal(calls[3].startMs, 1700000100000);
  assert.equal(opts.store.meetingSessionById(mid).lastEventAtMs, 1700000100000);
  opts.store.finishMeeting(mid);
  now += 300000; adapter.poll(opts.store.meetingSessionById(mid));
  assert.equal(calls.length, 4);
  await adapter.stop();
});

it('ends meetings on leave_reason=2 (push and pull) and poll error codes 122001/120004/10005 without ending on 1/3 or transient errors', async t => {
  const { MeetingAdapter } = await import('../src/meeting/adapter.mjs');
  const { hasMeetingEndedLeaveReason, isMeetingEndedError, meetingContextLines } = await import('../src/meeting/events.mjs');
  assert.equal(isMeetingEndedError(new Error('lark-cli meeting events failed (122001): meeting status unexpected')), true);
  assert.equal(isMeetingEndedError(new Error('lark-cli meeting events failed (120004): bot not in meeting')), true);
  assert.equal(isMeetingEndedError(new Error('lark-cli meeting events failed (10005): invalid status')), true);
  assert.equal(isMeetingEndedError(new Error('lark-cli meeting events failed (20001): ended')), true);
  assert.equal(isMeetingEndedError(new Error('MEETING_END')), true);
  assert.equal(isMeetingEndedError({ code: 122001 }), true);
  assert.equal(isMeetingEndedError(new Error('network timeout 1220010')), false);
  assert.equal(isMeetingEndedError(new Error('rate limited (429)')), false);

  assert.equal(hasMeetingEndedLeaveReason({ participant_left_items: [{ leave_reason: 2 }] }), true);
  assert.equal(hasMeetingEndedLeaveReason({ participant_left_items: [{ leave_reason: '2' }] }), true);
  assert.equal(hasMeetingEndedLeaveReason({ participant_left_items: [{ leave_reason: 1 }] }), false);
  assert.equal(hasMeetingEndedLeaveReason({ participant_left_items: [{ leave_reason: 3 }] }), false);
  assert.match(meetingContextLines({
    activity_event_type: 'participant_left',
    participant_left_items: [{ leave_reason: 2, participant: { id: 'ou_speaker', user_name: 'Speaker' } }],
  }).join(' '), /leave_reason=2/);

  // 1. Push participant_left with leave_reason=1 keeps meeting ACTIVE; leave_reason=2 ends it and flushes sibling transcript.
  const { opts, tasks, turns, mid } = fixture(t);
  let pulls = 0;
  const adapter = new MeetingAdapter({
    store: opts.store, logger: opts.logger, batchDelayMs: 60_000,
    onInboxReady: batch => opts.store && tasks.meetingWatch.capture(batch.meetingId),
    lark: { listMeetingEvents: async () => { pulls += 1; return { data: { events: [] } }; } },
  });
  await adapter.handleEvent({
    eventType: 'vc.bot.meeting_activity_v1', eventId: 'evt-leave-1', createTimeMs: 1_700_000_010_000,
    activityItems: [{
      meeting: { id: mid, meeting_no: '123456789' },
      activity_event_type: 'participant_left',
      participant_left_items: [{ leave_reason: 1, leave_time: '2023-11-14T22:13:30Z', participant: { id: 'ou_1', user_name: 'A' } }],
    }],
  });
  assert.equal(opts.store.meetingSessionById(mid).status, 'ACTIVE');
  await adapter.handleEvent({
    eventType: 'vc.bot.meeting_activity_v1', eventId: 'evt-leave-2', createTimeMs: 1_700_000_020_000,
    activityItems: [
      {
        meeting: { id: mid, meeting_no: '123456789' },
        activity_event_type: 'transcript_received',
        transcript_received_items: [{ sentence_id: 'tail-1', text: 'final sentence', end_time_ms: '1700000019000' }],
      },
      {
        meeting: { id: mid, meeting_no: '123456789' },
        activity_event_type: 'participant_left',
        participant_left_items: [{ leave_reason: 2, leave_time: '2023-11-14T22:13:40Z', participant: { id: 'ou_2', user_name: 'Speaker' } }],
      },
    ],
  });
  assert.equal(opts.store.meetingSessionById(mid).status, 'ENDED');
  assert.equal(opts.store.pendingMeetingEvents(mid).length, 0);
  assert.equal(pulls, 0, 'push leave_reason=2 ends without redundant failing poll');
  // Waiting watch worker wakes up and sees ended=true with the tail transcript.
  tasks.report('t1', { state: 'progress', summary: 'before end' });
  turns[0].resolve({});
  await settle();
  tasks.meetingWatch.tick();
  assert.equal(turns.length, 2);
  assert.equal(tasks.meetingWatch.read('t1', {}, true).ended, true);
  assert.ok(tasks.meetingWatch.read('t1', { query: 'final sentence' }).items.length === 1);

  // 2. Poll returning leave_reason=2 ends meeting cleanly without retrying.
  const midLeave = '734000000000000010';
  opts.store.ensureMeetingSession(midLeave, { meetingNumber: '111222333' });
  const pullAdapter = new MeetingAdapter({
    store: opts.store, logger: opts.logger, batchDelayMs: 60_000,
    lark: { listMeetingEvents: async () => ({
      data: { events: [{
        activity_event_type: 'participant_left',
        event_time: '2023-11-14T22:13:40Z',
        participant_left_items: [{ leave_reason: 2, leave_time: '2023-11-14T22:13:40Z', participant: { id: 'ou_2', user_name: 'Speaker' } }],
      }] },
    }) },
  });
  assert.equal(await pullAdapter._recoverMeeting(opts.store.meetingSessionById(midLeave)), true);
  assert.equal(opts.store.meetingSessionById(midLeave).status, 'ENDED');
  assert.equal(pullAdapter.backoff.has(midLeave), false);

  // 3. Poll errors 122001 / 120004 / 10005 mark meeting ENDED and clear backoff so polling stops.
  for (const [suffix, code] of [['11', 122001], ['12', 120004], ['13', 10005]]) {
    const id = `7340000000000000${suffix}`;
    opts.store.ensureMeetingSession(id, { meetingNumber: `1000000${suffix}` });
    let count = 0;
    const errAdapter = new MeetingAdapter({
      store: opts.store, logger: opts.logger, batchDelayMs: 60_000,
      lark: { listMeetingEvents: async () => { count += 1; throw new Error(`lark-cli meeting events failed (${code}): ended`); } },
    });
    assert.equal(await errAdapter._recoverMeeting(opts.store.meetingSessionById(id)), true);
    assert.equal(opts.store.meetingSessionById(id).status, 'ENDED');
    assert.equal(errAdapter.backoff.has(id), false);
    errAdapter.poll(opts.store.meetingSessionById(id));
    assert.equal(count, 1, `poll must stop after ${code}`);
    await errAdapter.stop();
  }
  await adapter.stop();
  await pullAdapter.stop();
});

it('pins pages until a checkpoint and only wakes for the next unread batch', async t => {
  const { w, tasks, turns, event, opts, mid, db } = fixture(t, { archive: false });
  for (let i = 0; i < 41; i++) event('line ' + i, 'k' + i);
  const first = w.read('t1', {}, true);
  assert.equal(first.more, true);
  assert.equal(first.items.length, 40);
  const extra = w.read('t1', { after: first.through }, true);
  assert.equal(extra.items.length, 1);
  tasks.report('t1', { state: 'progress', summary: 'forty' });
  turns[0].resolve({});
  await settle();
  w.tick();
  assert.equal(turns.length, 2);
  const last = w.read('t1', {}, true);
  assert.deepEqual(last.items, extra.items);
  event('late item', 'last');
  assert.deepEqual(w.read('t1', {}, true), last);
  tasks.report('t1', { state: 'progress', summary: 'forty one' });
  turns[1].resolve({});
  await settle();
  w.tick();
  assert.equal(turns.length, 2);
  opts.store.finishMeeting(mid);
  w.tick();
  assert.equal(turns.length, 3);
  assert.equal(w.read('t1', {}, true).items.length, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM meeting_exports').get().n, 0);
});

it('releases a stopped watch, drops its alerts and allows another task to bind', t => {
  const { w, tasks, row, event, mid, opts } = fixture(t);
  event('Projector?');
  assert.throws(() => w.validate(mid), /already assigned/);
  opts.store.ensureMeetingSession('200', { meetingNumber: '123456789' });
  assert.throws(() => w.resolve('123456789'), /Multiple/);
  tasks.stop('t1');
  assert.equal(w.get('t1'), undefined);
  assert.equal(w.hasAlert('t1', 1), false);
  assert.equal(w.capture(mid), false);
  tasks.create({ rows: [{ ...row, seq: 2, event_id: 'second' }], title: 'restart', runtime: 'pi', meetingWatch: { mid } });
  assert.equal(w.get('t2').mid, mid);
  assert.equal(w.get('t2').archive, 0);
});

it('retains bot messages without alerting on its own echo and expires unanswered alerts', t => {
  const { w, opts, mid, alerts } = fixture(t);
  w.connectors = { self: () => ({ id: 'ou_bot' }) };
  let now = Date.now();
  w.now = () => now;
  for (const id of ['ou_bot', 'ou_guest']) {
    opts.store.ingestMeetingEvent({
      meetingId: mid, eventKey: id, eventType: 'activity', activityType: 'chat_received', occurredAtMs: now,
      payload: { chat_received_items: [{ operator: { id }, content: 'Projector?' }] },
    });
    opts.store.commitMeetingInboxBatch(mid, opts.store.pendingMeetingEvents(mid));
    w.capture(mid);
    w.notify();
    assert.equal(alerts.length, id === 'ou_bot' ? 0 : 1);
  }
  const page = w.read('t1');
  assert.equal(page.items.length, 2);
  assert.equal(w.hasAlert('t1', page.through), true);
  now += 121_000;
  w.notify();
  assert.equal(w.hasAlert('t1', page.through), false);
});

it('does not commit a looping page token or overwrite a newer push cursor', async t => {
  const { MeetingAdapter } = await import('../src/meeting/adapter.mjs');
  const { opts, mid } = fixture(t);
  opts.store.updateMeetingProgress(mid, { pageToken: 'original' });
  let calls = 0;
  const adapter = new MeetingAdapter({ store: opts.store, logger: opts.logger, lark: {
    listMeetingEvents: async () => {
      if (++calls === 1) return { data: { has_more: true, page_token: 'original' } };
      opts.store.updateMeetingProgress(mid, { pageToken: 'push' });
      return { data: { events: [] } };
    },
  } });
  assert.equal(await adapter._recoverMeeting(opts.store.meetingSessionById(mid)), false);
  assert.equal(opts.store.meetingSessionById(mid).pageToken, 'original');
  assert.equal(await adapter._recoverMeeting(opts.store.meetingSessionById(mid)), true);
  assert.equal(opts.store.meetingSessionById(mid).pageToken, 'push');
  await adapter.stop();
});

it('exports at most two files after a long watch, independent of checkpoint count', async t => {
  const { w, opts, event, mid, writes, db } = fixture(t, { archive: true });
  for (let i = 0; i < 150; i++) {
    event('sentence ' + i, 'item-' + i);
    w.read('t1', {}, true);
    w.checkpoint('t1', { state: 'progress', summary: 'working ' + i });
    await w.exportOne();
  }
  assert.equal(writes.length, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM meeting_exports').get().n, 0);
  opts.store.finishMeeting(mid);
  w.read('t1', {}, true);
  w.checkpoint('t1', { state: 'done', draft: 'final minutes' });
  for (let i = 0; i < 3; i++) await w.exportOne();
  assert.equal(writes.length, 2);
  assert.match(writes[0][1], /final minutes/);
  const records = writes[1][1].split('\n').slice(2).map(line => JSON.parse(line));
  assert.equal(records.length, 150);
  assert.match(records[0].lines[0], /sentence 0$/);
  assert.match(records.at(-1).lines[0], /sentence 149$/);
});

it('processes committed events while the next sentence is still being batched', async t => {
  const { opts, w, tasks, turns, event, mid } = fixture(t);
  w.read('t1', {}, true);
  tasks.report('t1', { state: 'progress', summary: 'waiting' });
  turns[0].resolve({});
  await settle();
  event('ready');
  opts.store.ingestMeetingEvent({ meetingId: mid, eventKey: 'tail', eventType: 'activity', payload: {} });
  w.now = () => Date.now() + 50_000;
  w.tick();
  assert.equal(turns.length, 2);
  assert.equal(w.read('t1', {}, true).items.length, 1);
  tasks.stop('t1');
  await w.writing;
});
