// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  for (const timezone of ['Etc/Unknown', ':UTC', 'UTC0', '<+08>-8', ':/etc/localtime', '/etc/localtime']) {
    await assert.rejects(create({ timezone }), { code: 'invalid_input' });
  }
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

it('honors configured TZ when ICU silently falls back to a non-UTC host', async (t) => {
  // Simulate a New York host even on UTC CI. Explicit Intl zones still use real rules.
  const NativeFormat = Intl.DateTimeFormat;
  t.mock.method(Intl, 'DateTimeFormat', function (locale, options) {
    return new NativeFormat(locale, { timeZone: 'America/New_York', ...options });
  });
  const now = Date.parse('2030-01-02T01:00:00Z');
  const { call, acceptChat, repository } = setup(t, { now });
  const daily = { type: 'daily', time: '09:30' };
  delete process.env.TZ;
  assert.equal((await call('get_time')).data.timezone, 'America/New_York');
  process.env.TZ = '';
  assert.equal((await call('get_time')).data.timezone, 'America/New_York');
  assert.equal(TimerSchedule.normalize(daily, { nowMs: now }).nextRunAtMs, Date.parse('2030-01-02T14:30:00Z'));
  for (const [tz, zone, utc] of [
    ['<+08>-8', '+08:00', '01:30'], ['<-0330>3:30', '-03:30', '13:00'],
    ['IST-5:30', '+05:30', '04:00'], ['CST-08:00', '+08:00', '01:30'],
    ['GMT+8', '+08:00', '01:30'], ['GMT-0330', '-03:30', '13:00'], ['+05:45', '+05:45', '03:45'],
    [':UTC', 'UTC', '09:30'], [':Etc/UTC', 'UTC', '09:30'], [':Etc/GMT', 'UTC', '09:30'],
    [':Asia/Shanghai', 'Asia/Shanghai', '01:30'],
    ['UTC0', '+00:00', '09:30'], ['UTC+0', '+00:00', '09:30'], ['<+00>0', '+00:00', '09:30'],
  ]) {
    process.env.TZ = tz;
    const { data } = await call('get_time');
    const timer = TimerSchedule.normalize(daily, { nowMs: now });
    assert.equal(data.timezone, zone, tz);
    assert.equal(timer.schedule.timezone, zone, tz);
    assert.equal(timer.nextRunAtMs, Date.parse(`2030-01-02T${utc}:00Z`), tz);
  }

  acceptChat();
  const create = () => call('timer', {
    action: 'create', title: 'Stretch', text: 'Stretch', decision_id: 'evt-timer-request',
    delivery: { mode: 'owner' }, schedule: daily,
  });
  for (const tz of [
    '<+08>-8:60', '+25:00', 'EST5EDT,M3.2.0,M11.1.0', 'GMT+0800:00',
    ':Invalid/Zone', '::UTC', ':', ':+08:00', '   ', ':/tmp/localtime', '/etc/localtime.bak',
  ]) {
    process.env.TZ = tz;
    await assert.rejects(call('get_time'), /daemon timezone/, tz);
    await assert.rejects(create(), { code: 'invalid_input' }, tz);
  }
  assert.equal(repository.listActive().length, 0);
  process.env.TZ = 'UTC0';
  await create();
  const [stored] = repository.listActive();
  assert.equal(stored.timezone, '+00:00');
  assert.equal(stored.schedule.timezone, '+00:00');
});

it('uses named system rules for a linked or copied localtime file', async (t) => {
  let now = Date.parse('2030-01-02T01:00:00Z');
  const { call } = setup(t, { now: () => now });
  const zone = '/usr/share/zoneinfo/America/New_York';
  const rules = Buffer.from('TZif fixture');
  let target = zone;
  const read = fs.readFileSync;
  const realpath = fs.realpathSync;
  const stat = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...args) => file === '/usr/share/zoneinfo/' ? { mtimeMs: 1 } : stat(file, ...args));
  t.mock.method(fs, 'realpathSync', (file, ...args) => {
    if (file === '/etc/localtime') return target;
    if (file === '/usr/share/zoneinfo') return file;
    return realpath(file, ...args);
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === '/etc/localtime' || file === zone) return rules;
    if (String(file).startsWith('/usr/share/zoneinfo/')) return Buffer.from('other');
    return read(file, ...args);
  });
  for (const tz of [':/etc/localtime', '/etc/localtime']) {
    process.env.TZ = tz;
    if (process.platform === 'win32') {
      await assert.rejects(call('get_time'), /daemon timezone/);
      continue;
    }
    now = Date.parse('2030-01-02T01:00:00Z');
    const { data } = await call('get_time');
    assert.equal(data.timezone, 'America/New_York');
    assert.equal(data.local_time, '2030-01-01T20:00:00-05:00');
    const timer = TimerSchedule.normalize({ type: 'daily', time: '09:30' }, { nowMs: now });
    assert.equal(timer.nextRunAtMs, Date.parse('2030-01-02T14:30:00Z'));
    now = Date.parse('2030-07-02T01:00:00Z');
    assert.equal(TimerSchedule.nextAfter(timer.schedule, now), Date.parse('2030-07-02T13:30:00Z'));
    target = '/etc/localtime';
  }
});
