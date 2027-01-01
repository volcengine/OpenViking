import {
  formatCompileWallClockTime,
  localCompileScheduleToUtc,
  parseCompileWallClockTime,
  resolveCompileScheduleWeekday,
  utcCompileScheduleToLocal,
} from '../../client/compile-schedule.js';
import type { CompileConfig } from './preview-workflow-types.js';

export interface CompileScheduleDraft {
  mode: 'daily' | 'weekly' | 'none';
  time: string;
  weekday?: number;
}

export function initialScheduleDraft(
  initial: CompileConfig,
): CompileScheduleDraft {
  const initialSchedule = initial.auto_update ? initial.update_schedule : null;
  if (!initialSchedule) {
    return { mode: 'none', time: '', weekday: undefined };
  }
  const local = utcCompileScheduleToLocal({
    frequency: initialSchedule.frequency,
    hour: initialSchedule.hour ?? 0,
    minute: initialSchedule.minute ?? 0,
    weekday:
      initialSchedule.frequency === 'weekly'
        ? resolveCompileScheduleWeekday(initialSchedule.weekday)
        : undefined,
  });
  return {
    mode: initialSchedule.frequency,
    time: formatCompileWallClockTime(local.hour, local.minute),
    weekday: initialSchedule.frequency === 'weekly' ? local.weekday : undefined,
  };
}

function isSameDraft(
  a: CompileScheduleDraft,
  b: CompileScheduleDraft,
): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'none') return true;
  if (a.mode === 'daily') return a.time === b.time;
  return a.time === b.time && a.weekday === b.weekday;
}

export function compileScheduleFields(
  schedule: CompileScheduleDraft,
  initial?: CompileConfig,
  baselineDraft?: CompileScheduleDraft,
) {
  if (
    initial &&
    isSameDraft(baselineDraft ?? initialScheduleDraft(initial), schedule)
  ) {
    if (!initial.auto_update) {
      return {
        auto_update: false,
        update_schedule: initial.update_schedule ?? null,
      };
    }
    const saved = initial.update_schedule;
    if (saved) {
      return {
        auto_update: true,
        update_schedule: {
          frequency: saved.frequency,
          hour: saved.hour ?? 0,
          minute: saved.minute ?? 0,
          ...(saved.frequency === 'weekly'
            ? { weekday: resolveCompileScheduleWeekday(saved.weekday) }
            : {}),
        },
      };
    }
  }
  const { mode, time, weekday } = schedule;
  if (mode === 'none') {
    return { auto_update: false, update_schedule: null };
  }
  const parsed = parseCompileWallClockTime(time);
  if (!parsed) {
    throw new RangeError('Invalid compile schedule time');
  }
  const utc = localCompileScheduleToUtc({
    frequency: mode,
    hour: parsed.hour,
    minute: parsed.minute,
    ...(mode === 'weekly' ? { weekday } : {}),
  });
  return {
    auto_update: true,
    update_schedule: {
      frequency: mode,
      hour: utc.hour,
      minute: utc.minute,
      ...(mode === 'weekly' ? { weekday: utc.weekday } : {}),
    },
  };
}
