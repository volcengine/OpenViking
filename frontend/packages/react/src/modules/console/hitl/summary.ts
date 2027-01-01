import {
  formatCompileWallClockTime,
  formatUtcOffsetLabel,
  parseCompileWallClockTime,
  zonedCompileScheduleToLocal,
} from '../../../client/compile-schedule.js';
import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';
import type { Locale } from '../../../shared/locale.js';
import type { ConsoleHitlOptions, HitlGroup } from './types.js';
import { groupsIn, object, parse, text, weekdays } from './protocol.js';
import { hitlLabels } from './locales.js';
import { formatCompileUriLabel } from './uris.js';

const builtinTypes = new Set([
  'compile_output_type',
  'compile_source',
  'compile_target',
  'compile_name',
  'compile_skill',
  'compile_instruction',
  'compile_schedule',
]);
function readable(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(readable).join('\n');
  const record = object(value);
  if (record)
    return Object.entries(record)
      .map(([key, item]) => `${key}: ${readable(item)}`)
      .join('\n');
  return typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : '';
}

function answerRows(
  raw: string,
  groups: Map<string, HitlGroup>,
  _locale: Locale,
  options?: ConsoleHitlOptions,
) {
  const body = object(parse(raw));
  if (
    body?.type !== 'request_user_input_response' ||
    body.schema_version !== '1.0' ||
    !text(body.tool_call_id) ||
    !Array.isArray(body.answers) ||
    !body.answers.length
  )
    return;
  const group = groups.get(body.tool_call_id);
  const labels = hitlLabels();
  const interaction = resolveInteractionLabels();
  const rows: { label: string; value: string }[] = [];
  for (const [index, value] of body.answers.entries()) {
    const answer = object(value);
    if (!answer || !text(answer.card_type) || !('value' in answer)) return;
    const card = group?.cards[index];
    if (card && card.cardType !== answer.card_type) return;
    if (
      !builtinTypes.has(answer.card_type) &&
      !options?.cards?.[answer.card_type] &&
      !card?.options
    )
      return;
    const label = text(answer.title)
      ? answer.title
      : (card?.title ?? answer.card_type);
    let result = readable(answer.value);
    if (card?.options?.summarize)
      result = card.options.summarize(answer.value, card);
    else if (card?.request.kind === 'choice') {
      const option = card.request.options.find(
        (item) => item.value === answer.value,
      );
      if (typeof option?.label === 'string') result = option.label;
    } else if (
      answer.card_type === 'compile_target' &&
      typeof answer.value === 'string' &&
      !card?.options?.createRequest
    ) {
      result = formatCompileUriLabel(answer.value);
    } else if (answer.card_type === 'compile_schedule') {
      const schedule = object(answer.value);
      if (
        !schedule ||
        !['disabled', 'daily', 'weekly'].includes(String(schedule.frequency))
      )
        return;
      if (schedule.frequency === 'disabled') result = interaction.scheduleNone;
      else {
        const rawTime = schedule.time;
        if (typeof rawTime !== 'string') return;
        const parsedTime = parseCompileWallClockTime(rawTime);
        if (!parsedTime) return;
        const day = weekdays.indexOf(
          schedule.weekday as (typeof weekdays)[number],
        );
        if (schedule.frequency === 'weekly' && day < 0) return;
        const isCustomCard = Boolean(
          card
            ? card.options?.createRequest
            : options?.cards?.[answer.card_type]?.createRequest,
        );
        const explicitTimezone = text(schedule.timezone)
          ? schedule.timezone
          : undefined;
        const sourceTimezone = isCustomCard
          ? undefined
          : card
            ? (explicitTimezone ?? 'UTC')
            : explicitTimezone;
        const local = sourceTimezone
          ? zonedCompileScheduleToLocal(
              {
                frequency: schedule.frequency as 'daily' | 'weekly',
                hour: parsedTime.hour,
                minute: parsedTime.minute,
                ...(schedule.frequency === 'weekly'
                  ? { weekday: day + 1 }
                  : {}),
              },
              sourceTimezone,
            )
          : undefined;
        const displayTime = local
          ? formatCompileWallClockTime(local.hour, local.minute)
          : rawTime;
        const displayDay = local?.weekday ? local.weekday - 1 : day;
        result =
          schedule.frequency === 'weekly'
            ? labels.weekly(
                interaction.weekdays[displayDay] ?? String(schedule.weekday),
                displayTime,
              )
            : labels.daily(displayTime);
        const displayTimezone = local
          ? formatUtcOffsetLabel()
          : explicitTimezone;
        if (displayTimezone) result += ` (${displayTimezone})`;
      }
    }
    rows.push({ label, value: result || labels.empty });
  }
  return rows;
}

/** Presentation metadata never replaces the original text used by transport or storage. */
export function summarizeMessages(
  messages: readonly VikingBotMessage[],
  locale: Locale,
  options?: ConsoleHitlOptions,
) {
  const groups = new Map(
    groupsIn(messages, options).map((group) => [group.id, group]),
  );
  let hasAnswerSummary = false;
  const presented = messages.map((message) => {
    const part = message.parts[0];
    if (
      message.role !== 'user' ||
      message.parts.length !== 1 ||
      part?.type !== 'text'
    )
      return message;
    const answerSummary = answerRows(part.text, groups, locale, options);
    if (!answerSummary) return message;
    hasAnswerSummary = true;
    return { ...message, answerSummary };
  });
  return hasAnswerSummary ? presented : messages;
}
