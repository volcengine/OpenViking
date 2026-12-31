import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  getTimezoneOffsetMinutes,
  parseCompileWallClockTime,
  zonedCompileScheduleToLocal,
} from '../../../client/compile-schedule.js';
import type {
  VikingBotInteractionRequest,
  VikingBotScheduleValue,
} from '../../../components/viking-bot/interaction/types.js';

import type { ConsoleHitlCard } from './types.js';
import { object, text, weekdays } from './json.js';

export function builtinRequest(
  card: ConsoleHitlCard,
): VikingBotInteractionRequest | undefined {
  const { cardType, title: question, payload: p } = card;
  if (cardType === 'compile_output_type' || cardType === 'compile_skill') {
    const skill = cardType === 'compile_skill';
    const raw = skill ? (p.candidates ?? []) : p.options;
    if (!Array.isArray(raw) || (!skill && !raw.length)) return;
    const options = raw.map(object);
    if (
      options.some(
        (item) => !text(item?.label) || !text(item?.[skill ? 'uri' : 'value']),
      )
    )
      return;
    const values = options.map((item) => ({
      label: item!.label as string,
      value: item![skill ? 'uri' : 'value'] as string,
      ...(skill && typeof item!.description === 'string'
        ? { description: item!.description }
        : {}),
    }));
    if (new Set(values.map((item) => item.value)).size !== values.length)
      return;
    const suggestion = skill
      ? undefined
      : values.find(({ value }) => value === p.suggested_value)?.value;
    return {
      kind: 'choice',
      question,
      options: values,
      customOption: skill || undefined,
      ...(suggestion === undefined ? {} : { defaultValue: suggestion }),
    };
  }
  if (
    [
      'compile_source',
      'compile_target',
      'compile_name',
      'compile_instruction',
    ].includes(cardType)
  ) {
    if (p.description !== undefined && typeof p.description !== 'string')
      return;
    if (
      p.suggested_value !== undefined &&
      typeof p.suggested_value !== 'string'
    )
      return;
    if (p.current_value !== undefined && typeof p.current_value !== 'string')
      return;
    if (
      p.suggested_values !== undefined &&
      (!Array.isArray(p.suggested_values) || !p.suggested_values.every(text))
    )
      return;
    return {
      kind: 'text',
      question,
      required: cardType !== 'compile_instruction',
      defaultValue:
        cardType === 'compile_instruction'
          ? p.current_value
          : cardType === 'compile_source'
            ? ''
            : p.suggested_value,
      description: p.description,
      multiline:
        cardType === 'compile_instruction' || cardType === 'compile_source',
    };
  }
  if (cardType !== 'compile_schedule') return;
  const localTimezone = formatUtcOffsetLabel();
  if (p.initial_value === undefined)
    return {
      kind: 'schedule',
      question,
      defaultValue: { mode: 'none' },
      timezone: localTimezone,
    };
  const initial = object(p.initial_value);
  if (
    !initial ||
    !['disabled', 'daily', 'weekly'].includes(String(initial.frequency))
  )
    return;
  const sourceTimezone = initial.timezone ?? 'UTC';
  if (
    !text(sourceTimezone) ||
    getTimezoneOffsetMinutes(sourceTimezone) === undefined
  )
    return;
  const parsedTime =
    typeof initial.time === 'string'
      ? parseCompileWallClockTime(initial.time)
      : undefined;
  if (initial.frequency !== 'disabled' && !parsedTime) return;
  const weekday =
    weekdays.indexOf(initial.weekday as (typeof weekdays)[number]) + 1;
  if (initial.frequency === 'weekly' && !weekday) return;
  let defaultValue: VikingBotScheduleValue;
  if (initial.frequency === 'disabled') {
    defaultValue = { mode: 'none' };
  } else {
    const local = zonedCompileScheduleToLocal(
      {
        frequency: initial.frequency as 'daily' | 'weekly',
        hour: parsedTime!.hour,
        minute: parsedTime!.minute,
        ...(initial.frequency === 'weekly' ? { weekday } : {}),
      },
      sourceTimezone,
    );
    if (!local) return;
    const localTime = formatCompileWallClockTime(local.hour, local.minute);
    defaultValue =
      initial.frequency === 'daily'
        ? { mode: 'daily', time: localTime }
        : {
            mode: 'weekly',
            time: localTime,
            weekday: local.weekday ?? 1,
          };
  }
  return { kind: 'schedule', question, defaultValue, timezone: localTimezone };
}
