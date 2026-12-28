// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { it } from 'node:test';
import { TimerSchedule } from '../src/timers.mjs';
import { setup } from './timer-fixture.mjs';

it('get_time reports the daemon local date and offset at the requested instant', async (t) => {
  let now = Date.parse('2030-01-02T01:00:00.000Z');
  const { call, acceptChat, repository } = setup(t, { now: () => now });
  // The child starts with a quoted POSIX TZ. Check both the displayed
  // clock and an actual persisted timer before changing the environment.
  const { data: clock } = await call('get_time');
  assert.equal(clock.local_time, '2030-01-02T09:00:00+08:00');
  acceptChat();
  const create = (fields = {}) => call('timer', {
    action: 'create', title: 'Stretch', text: 'Stretch', decision_id: 'evt-timer-request',
    delivery: { mode: 'owner' }, schedule: { type: 'daily', time: '09:30' }, ...fields,
  });
  await assert.rejects(create({ timezone: 'Etc/Unknown' }), { code: 'invalid_input' });
  await assert.rejects(create({ schedule: { type: 'daily', time: '09:30', timezone: 'Invalid/Zone' } }), { code: 'invalid_input' });
  assert.equal(repository.listActive().length, 0);
  const { data: timer } = await create();
  assert.equal(timer.timezone, clock.timezone);
  assert.equal(timer.next_run_at_ms, Date.parse('2030-01-02T01:30:00Z'));
  const [stored] = repository.listActive();
  assert.equal(stored.schedule.timezone, clock.timezone);

  for (const [zone, utc, local] of [
    ['<-0330>3:30', '2030-01-02T01:00:00.000Z', '2030-01-01T21:30:00-03:30'],
    ['+05:45', '2030-01-02T01:00:00.000Z', '2030-01-02T06:45:00+05:45'],
    ['UTC', '2030-01-02T01:00:00.000Z', '2030-01-02T01:00:00+00:00'],
    ['Asia/Shanghai', '2030-01-01T17:00:00.123Z', '2030-01-02T01:00:00.123+08:00'],
    ['Asia/Kolkata', '2030-01-02T01:00:00.000Z', '2030-01-02T06:30:00+05:30'],
    ['America/New_York', '2026-03-08T06:59:59.000Z', '2026-03-08T01:59:59-05:00'],
    ['America/New_York', '2026-03-08T07:00:00.000Z', '2026-03-08T03:00:00-04:00'],
  ]) {
    process.env.TZ = zone;
    now = Date.parse(utc);
    const { text, data } = await call('get_time');
    assert.deepEqual(JSON.parse(text), data);
    assert.equal(data.local_time, local);
    assert.equal(data.now, utc);
    assert.equal(data.now_ms, now);
    assert.equal(Date.parse(data.local_time), now);
  }
  // A POSIX TZ that libc and ICU read differently: local_time follows the
  // reported timezone, which timers default to.
  for (const zone of ['GMT+8', '<+08>-8']) {
    process.env.TZ = zone;
    now = Date.parse('2030-01-02T01:00:00.000Z');
    const { data } = await call('get_time');
    const offset = new Intl.DateTimeFormat('en-US', { timeZone: data.timezone, timeZoneName: 'longOffset' })
      .formatToParts(new Date(now)).find((part) => part.type === 'timeZoneName').value;
    assert.ok(data.local_time.endsWith(offset === 'GMT' ? '+00:00' : offset.slice(3)), `${zone}: ${data.local_time} in ${data.timezone}`);
    assert.equal(Date.parse(data.local_time), now);
    if (zone === '<+08>-8') assert.equal(data.local_time, '2030-01-02T09:00:00+08:00');
  }

  const daily = { type: 'daily', time: '09:30' };
  for (const zone of ['<+08>-8:60', '+25:00', 'Invalid/Zone']) {
    process.env.TZ = zone;
    await assert.rejects(call('get_time'), /daemon timezone/);
    assert.throws(() => TimerSchedule.normalize(daily), /daemon timezone/);
  }
  assert.equal(TimerSchedule.normalize(daily, { nowMs: now, timezone: '-03:30' }).timezone, '-03:30');
  assert.equal(TimerSchedule.normalize({ ...daily, timezone: 'America/New_York' }, { nowMs: now }).timezone, 'America/New_York');
  assert.equal(TimerSchedule.nextAfter(stored.schedule, timer.next_run_at_ms), Date.parse('2030-01-03T01:30:00Z'));
});
