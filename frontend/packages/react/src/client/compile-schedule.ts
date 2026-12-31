/** ISO weekday numbering: Monday=1 through Sunday=7. */
export type CompileScheduleWeekdayNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface CompileWallClockSchedule {
  frequency: 'daily' | 'weekly';
  hour: number;
  minute: number;
  weekday?: number | null;
}

export interface ConvertedCompileWallClock {
  hour: number;
  minute: number;
  weekday?: CompileScheduleWeekdayNumber;
}

const MINUTES_PER_DAY = 1440;

/** Apply the default only when a weekly compile schedule has no weekday. */
export function resolveCompileScheduleWeekday<T extends number>(
  weekday: T | null | undefined,
): T | 1 {
  return weekday ?? 1;
}

/** Minutes equal to `UTC - local` (matching Date#getTimezoneOffset; e.g. -480 for UTC+8). */
export function getLocalTimezoneOffsetMinutes(date: Date = new Date()): number {
  const offset = date.getTimezoneOffset();
  return offset === 0 ? 0 : offset;
}

/** Compute `UTC - zone` offset minutes for an IANA timezone at the given instant. */
export function getTimezoneOffsetMinutes(
  timeZone: string,
  date: Date = new Date(),
): number | undefined {
  const trimmed = timeZone.trim();
  if (!trimmed) return undefined;
  if (trimmed === 'UTC' || trimmed === 'Etc/UTC' || trimmed === 'GMT') {
    return 0;
  }
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: trimmed,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const read = (type: Intl.DateTimeFormatPartTypes) =>
      Number(parts.find((item) => item.type === type)?.value);
    const year = read('year');
    const month = read('month');
    const day = read('day');
    const rawHour = read('hour');
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = read('minute');
    const second = read('second');
    if (
      [year, month, day, hour, minute, second].some(
        (value) => !Number.isFinite(value),
      )
    ) {
      return undefined;
    }
    const zonedUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
    const instantSecMs = Math.floor(date.getTime() / 1000) * 1000;
    const offset = Math.round((instantSecMs - zonedUtcMs) / 60000);
    return offset === 0 ? 0 : offset;
  } catch {
    return undefined;
  }
}

/** Format a `UTC - local` offset in minutes as `UTC`, `UTC+8`, `UTC-5`, or `UTC+5:30`. */
export function formatUtcOffsetLabel(
  offsetMinutes: number = getLocalTimezoneOffsetMinutes(),
): string {
  if (!Number.isFinite(offsetMinutes)) {
    return 'UTC';
  }
  const eastMinutes = Math.round(-offsetMinutes);
  if (eastMinutes === 0) {
    return 'UTC';
  }
  const sign = eastMinutes > 0 ? '+' : '-';
  const abs = Math.abs(eastMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(minutes).padStart(2, '0')}`;
}

export function formatCompileWallClockTime(
  hour: number,
  minute: number,
): string {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

export function parseCompileWallClockTime(
  time: string,
): { hour: number; minute: number } | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!match) return undefined;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

function shiftCompileWallClock(
  schedule: CompileWallClockSchedule,
  deltaMinutes: number,
): ConvertedCompileWallClock {
  if (
    !Number.isFinite(schedule.hour) ||
    !Number.isFinite(schedule.minute) ||
    !Number.isFinite(deltaMinutes)
  ) {
    throw new RangeError('Invalid compile schedule time or timezone offset');
  }
  const totalMinutes =
    Math.trunc(schedule.hour) * 60 +
    Math.trunc(schedule.minute) +
    Math.round(deltaMinutes);
  const dayDelta = Math.floor(totalMinutes / MINUTES_PER_DAY);
  const normalized =
    ((totalMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  if (schedule.frequency === 'weekly') {
    const rawWeekday = resolveCompileScheduleWeekday(schedule.weekday);
    const baseWeekday =
      Number.isInteger(rawWeekday) && rawWeekday >= 1 && rawWeekday <= 7
        ? rawWeekday
        : 1;
    const weekday = (((((baseWeekday - 1 + dayDelta) % 7) + 7) % 7) +
      1) as CompileScheduleWeekdayNumber;
    return { hour, minute, weekday };
  }
  return { hour, minute };
}

/** Convert a UTC daily/weekly schedule into browser local wall-clock time. */
export function utcCompileScheduleToLocal(
  schedule: CompileWallClockSchedule,
  offsetMinutes: number = getLocalTimezoneOffsetMinutes(),
): ConvertedCompileWallClock {
  return shiftCompileWallClock(schedule, -offsetMinutes);
}

/** Convert a browser local daily/weekly schedule into UTC wall-clock time. */
export function localCompileScheduleToUtc(
  schedule: CompileWallClockSchedule,
  offsetMinutes: number = getLocalTimezoneOffsetMinutes(),
): ConvertedCompileWallClock {
  return shiftCompileWallClock(schedule, offsetMinutes);
}

/** Convert a daily/weekly schedule expressed in an IANA timezone into browser local wall-clock time. */
export function zonedCompileScheduleToLocal(
  schedule: CompileWallClockSchedule,
  sourceTimeZone: string,
  localOffsetMinutes: number = getLocalTimezoneOffsetMinutes(),
  date: Date = new Date(),
): ConvertedCompileWallClock | undefined {
  const sourceOffset = getTimezoneOffsetMinutes(sourceTimeZone, date);
  if (sourceOffset === undefined) {
    return undefined;
  }
  return shiftCompileWallClock(schedule, sourceOffset - localOffsetMinutes);
}
