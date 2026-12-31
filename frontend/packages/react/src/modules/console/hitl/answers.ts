import {
  formatCompileWallClockTime,
  localCompileScheduleToUtc,
  parseCompileWallClockTime,
  zonedCompileScheduleToLocal,
} from '../../../client/compile-schedule.js';
import type {
  VikingBotInteractionAnswer,
  VikingBotScheduleValue,
} from '../../../components/viking-bot/interaction/types.js';

import type { HitlCard, HitlGroup } from './types.js';
import {
  compileTargetError,
  parseCompileUri,
  parseSourceUris,
  splitSourceLines,
} from './uris.js';
import { object, text, weekdays } from './json.js';

function isSameSchedule(
  a: VikingBotScheduleValue,
  b: VikingBotScheduleValue,
): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 'none') return true;
  if (a.mode === 'daily' && b.mode === 'daily') return a.time === b.time;
  return (
    a.mode === 'weekly' &&
    b.mode === 'weekly' &&
    a.time === b.time &&
    a.weekday === b.weekday
  );
}

function preservedInitialUtcSchedule(card: HitlCard) {
  const initial = object(card.payload.initial_value);
  if (
    !initial ||
    (initial.frequency !== 'daily' && initial.frequency !== 'weekly') ||
    typeof initial.time !== 'string'
  )
    return undefined;
  const parsed = parseCompileWallClockTime(initial.time);
  if (!parsed) return undefined;
  const dayIndex = weekdays.indexOf(
    initial.weekday as (typeof weekdays)[number],
  );
  if (initial.frequency === 'weekly' && dayIndex < 0) return undefined;
  const sourceTimezone = text(initial.timezone)
    ? initial.timezone.trim()
    : 'UTC';
  if (
    sourceTimezone === 'UTC' ||
    sourceTimezone === 'Etc/UTC' ||
    sourceTimezone === 'GMT'
  ) {
    return {
      frequency: initial.frequency,
      time: initial.time,
      timezone: 'UTC',
      ...(initial.frequency === 'weekly' ? { weekday: initial.weekday } : {}),
    };
  }
  const utc = zonedCompileScheduleToLocal(
    {
      frequency: initial.frequency,
      hour: parsed.hour,
      minute: parsed.minute,
      ...(initial.frequency === 'weekly' ? { weekday: dayIndex + 1 } : {}),
    },
    sourceTimezone,
    0,
  );
  if (!utc) return undefined;
  return {
    frequency: initial.frequency,
    time: formatCompileWallClockTime(utc.hour, utc.minute),
    timezone: 'UTC',
    ...(initial.frequency === 'weekly'
      ? { weekday: weekdays[(utc.weekday ?? 1) - 1] }
      : {}),
  };
}

function wireValue(card: HitlCard, answer: VikingBotInteractionAnswer) {
  if (card.options?.serialize) return card.options.serialize(answer, card);
  if (answer.kind === 'schedule') {
    if (answer.value.mode === 'none') return { frequency: 'disabled' };
    if (card.cardType !== 'compile_schedule' || card.options?.createRequest) {
      return {
        frequency: answer.value.mode,
        time: answer.value.time,
        timezone:
          card.request.kind === 'schedule' ? card.request.timezone : undefined,
        ...(answer.value.mode === 'weekly'
          ? { weekday: weekdays[answer.value.weekday - 1] }
          : {}),
      };
    }
    if (
      card.request.kind === 'schedule' &&
      isSameSchedule(answer.value, card.request.defaultValue)
    ) {
      const preserved = preservedInitialUtcSchedule(card);
      if (preserved) return preserved;
    }
    const parsed = parseCompileWallClockTime(answer.value.time);
    if (!parsed) throw new Error('Invalid compile schedule time');
    const utc = localCompileScheduleToUtc({
      frequency: answer.value.mode,
      hour: parsed.hour,
      minute: parsed.minute,
      ...(answer.value.mode === 'weekly'
        ? { weekday: answer.value.weekday }
        : {}),
    });
    return {
      frequency: answer.value.mode,
      time: formatCompileWallClockTime(utc.hour, utc.minute),
      timezone: 'UTC',
      ...(answer.value.mode === 'weekly'
        ? { weekday: weekdays[(utc.weekday ?? 1) - 1] }
        : {}),
    };
  }
  if (card.cardType === 'compile_source' && answer.kind === 'text') {
    // A replacement card owns its validation; preserve its prior string-list payload.
    if (card.options?.createRequest) return splitSourceLines(answer.value);
    const sources = parseSourceUris(answer.value);
    if (!sources?.length) throw new Error('Invalid compile source directories');
    return sources;
  }
  if (card.cardType === 'compile_target' && answer.kind === 'text') {
    const target = parseCompileUri(answer.value);
    // Host text may carry presets, while valid URI answers keep canonical wire formatting.
    if (card.options?.createRequest) return target ?? answer.value;
    if (!target || compileTargetError(target))
      throw new Error('Invalid compile output directory');
    return target;
  }
  return answer.value;
}

export function formatAnswers(
  group: HitlGroup,
  answers: readonly VikingBotInteractionAnswer[],
) {
  if (
    answers.length !== group.cards.length ||
    answers.some(
      (answer, index) => answer.kind !== group.cards[index]?.request.kind,
    )
  )
    throw new Error('Answers do not match the requested cards');
  return JSON.stringify({
    type: 'request_user_input_response',
    schema_version: '1.0',
    tool_call_id: group.id,
    answers: group.cards.map((card, index) => ({
      card_type: card.cardType,
      title: card.title,
      value: wireValue(card, answers[index]),
    })),
  });
}
