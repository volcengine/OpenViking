import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  getTimezoneOffsetMinutes,
  localCompileScheduleToUtc,
  parseCompileWallClockTime,
  resolveCompileScheduleWeekday,
  utcCompileScheduleToLocal,
  zonedCompileScheduleToLocal,
} from '@openviking/react/client';

test('formatUtcOffsetLabel formats positive, negative, fractional and zero UTC offsets', () => {
  assert.equal(formatUtcOffsetLabel(0), 'UTC');
  assert.equal(formatUtcOffsetLabel(-0), 'UTC');
  assert.equal(formatUtcOffsetLabel(-480), 'UTC+8');
  assert.equal(formatUtcOffsetLabel(300), 'UTC-5');
  assert.equal(formatUtcOffsetLabel(-330), 'UTC+5:30');
  assert.equal(formatUtcOffsetLabel(-345), 'UTC+5:45');
  assert.equal(formatUtcOffsetLabel(210), 'UTC-3:30');
});

test('localCompileScheduleToUtc and utcCompileScheduleToLocal are exact inverses across day/week boundaries', () => {
  // UTC+8 (offset = -480): Monday 02:15 local -> Sunday 18:15 UTC
  const utcPlus8 = localCompileScheduleToUtc(
    { frequency: 'weekly', weekday: 1, hour: 2, minute: 15 },
    -480,
  );
  assert.deepEqual(utcPlus8, { weekday: 7, hour: 18, minute: 15 });
  assert.deepEqual(
    utcCompileScheduleToLocal({ frequency: 'weekly', ...utcPlus8 }, -480),
    { weekday: 1, hour: 2, minute: 15 },
  );

  // UTC-5 (offset = +300): Sunday 22:30 local -> Monday 03:30 UTC
  const utcMinus5 = localCompileScheduleToUtc(
    { frequency: 'weekly', weekday: 7, hour: 22, minute: 30 },
    300,
  );
  assert.deepEqual(utcMinus5, { weekday: 1, hour: 3, minute: 30 });
  assert.deepEqual(
    utcCompileScheduleToLocal({ frequency: 'weekly', ...utcMinus5 }, 300),
    { weekday: 7, hour: 22, minute: 30 },
  );

  // UTC+5:30 (offset = -330): daily 00:15 local -> 18:45 UTC
  const istUtc = localCompileScheduleToUtc(
    { frequency: 'daily', hour: 0, minute: 15 },
    -330,
  );
  assert.deepEqual(istUtc, { hour: 18, minute: 45 });
  assert.deepEqual(
    utcCompileScheduleToLocal({ frequency: 'daily', ...istUtc }, -330),
    { hour: 0, minute: 15 },
  );

  // UTC (offset = 0): unchanged
  assert.deepEqual(
    localCompileScheduleToUtc(
      { frequency: 'weekly', weekday: 3, hour: 9, minute: 5 },
      0,
    ),
    { weekday: 3, hour: 9, minute: 5 },
  );
});

test('zonedCompileScheduleToLocal converts UTC and legacy IANA timezones to local time', () => {
  const winter = new Date('2026-01-15T12:00:00Z');
  assert.equal(getTimezoneOffsetMinutes('UTC', winter), 0);
  assert.equal(getTimezoneOffsetMinutes('Asia/Shanghai', winter), -480);
  assert.equal(getTimezoneOffsetMinutes('America/New_York', winter), 300);
  assert.equal(getTimezoneOffsetMinutes('Not/AZone', winter), undefined);

  assert.deepEqual(
    zonedCompileScheduleToLocal(
      { frequency: 'daily', hour: 1, minute: 30 },
      'UTC',
      -480,
      winter,
    ),
    { hour: 9, minute: 30 },
  );

  assert.deepEqual(
    zonedCompileScheduleToLocal(
      { frequency: 'daily', hour: 9, minute: 30 },
      'Asia/Shanghai',
      -480,
      winter,
    ),
    { hour: 9, minute: 30 },
  );

  assert.deepEqual(
    zonedCompileScheduleToLocal(
      { frequency: 'weekly', weekday: 1, hour: 20, minute: 0 },
      'America/New_York',
      -480,
      winter,
    ),
    { weekday: 2, hour: 9, minute: 0 },
  );
});

test('formatCompileWallClockTime, parseCompileWallClockTime and guards handle invalid inputs', () => {
  assert.equal(formatCompileWallClockTime(1, 5), '01:05');
  assert.deepEqual(parseCompileWallClockTime('09:30'), { hour: 9, minute: 30 });
  assert.equal(parseCompileWallClockTime(''), undefined);
  assert.equal(parseCompileWallClockTime('24:00'), undefined);
  assert.equal(formatUtcOffsetLabel(-0.2), 'UTC');
  assert.equal(formatUtcOffsetLabel(Number.NaN), 'UTC');
  assert.equal(resolveCompileScheduleWeekday(undefined), 1);
  assert.equal(resolveCompileScheduleWeekday(5), 5);
  assert.deepEqual(
    utcCompileScheduleToLocal(
      { frequency: 'weekly', weekday: 0, hour: 12, minute: 0 },
      0,
    ),
    { weekday: 1, hour: 12, minute: 0 },
  );
  assert.throws(
    () =>
      localCompileScheduleToUtc(
        { frequency: 'daily', hour: Number.NaN, minute: 0 },
        -480,
      ),
    RangeError,
  );
});
