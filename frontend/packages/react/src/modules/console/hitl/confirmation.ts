import type { OvClient, OvRequestOptions } from '../../../client/types.js';
import type { VikingBotConfirmationRow } from '../../../components/viking-bot/confirmation/types.js';
import type { VikingBotInteractionAnswer } from '../../../components/viking-bot/interaction/types.js';

import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';
import type { VikingBotMessage } from '../../../components/viking-bot/model.js';
import { isSystemUri } from '../../../shared/resource-uri.js';
import type { HitlGroup } from './types.js';
import {
  checkDestination,
  statCompileLocation,
} from './directory-validation.js';
import {
  compileTargetError,
  formatCompileUriLabel,
  normalizeCompileName,
  overlapsSource,
  parseCompileUri,
  parseSourceUris,
  validCompileName,
} from './uris.js';
import { hitlLabels, type CompileCardType } from './locales.js';
import { object, parse } from './json.js';
import { rowOrderedCards } from './row-order.js';

type Answers = Record<string, VikingBotInteractionAnswer>;
type WikiConfirmationScope = { userId?: string };
type WikiConfirmationValidation = WikiConfirmationScope & {
  requestOptions?: OvRequestOptions;
  signal: AbortSignal;
};

/** Review a complete set of suggested answers without bypassing a question the tool still needs answered. */
export function wikiConfirmation(
  group: HitlGroup,
  turn: VikingBotMessage | undefined,
  { userId }: WikiConfirmationScope = {},
) {
  const userInput = turn?.parts.find((part) => part.type === 'text');
  if (
    userInput?.type === 'text' &&
    object(parse(userInput.text))?.type === 'request_user_input_response'
  )
    return;

  const seen = new Set<string>();
  const answers: Answers = {};
  const rows: VikingBotConfirmationRow[] = [];
  const labels = hitlLabels();
  let sources: string[] = [];
  let skill = '';
  let target = '';
  for (const card of rowOrderedCards(group.cards)) {
    const { cardType, request, payload } = card;
    if (card.options || seen.has(cardType)) return;
    seen.add(cardType);
    let answer: VikingBotInteractionAnswer | undefined;
    let display: string | undefined;
    if (cardType === 'compile_name' && request.kind === 'text') {
      const name = request.defaultValue;
      if (name && validCompileName(normalizeCompileName(name)))
        answer = { kind: 'text', value: name };
    } else if (cardType === 'compile_source' && request.kind === 'text') {
      const candidates = payload.suggested_values;
      if (
        !Array.isArray(candidates) ||
        !candidates.every((uri) => typeof uri === 'string')
      )
        return;
      const selected = parseSourceUris(candidates.join('\n'));
      if (selected?.length) {
        sources = selected;
        answer = { kind: 'text', value: selected.join('\n') };
      }
    } else if (
      cardType === 'compile_output_type' &&
      request.kind === 'choice'
    ) {
      // The tool suggests one of its options; a lone option is the default.
      const selected =
        request.options.find(
          (option) => option.value === payload.suggested_value,
        ) ?? (request.options.length === 1 ? request.options[0] : undefined);
      if (selected) {
        answer = { kind: 'choice', value: selected.value };
        display =
          typeof selected.label === 'string' ? selected.label : selected.value;
      }
    } else if (cardType === 'compile_skill' && request.kind === 'choice') {
      const selected =
        request.options.find(
          (option) => option.value === payload.suggested_value,
        ) ?? (request.options.length === 1 ? request.options[0] : undefined);
      const uri = selected && parseCompileUri(selected.value);
      if (uri) {
        skill = uri;
        answer = { kind: 'choice', value: selected.value };
        display =
          typeof selected.label === 'string'
            ? selected.label
            : formatCompileUriLabel(uri);
      }
    } else if (cardType === 'compile_target' && request.kind === 'text') {
      const uri = parseCompileUri(request.defaultValue ?? '');
      if (uri && !compileTargetError(uri)) {
        target = uri;
        answer = { kind: 'text', value: uri };
      }
    } else if (cardType === 'compile_instruction' && request.kind === 'text') {
      answer = { kind: 'text', value: request.defaultValue ?? '' };
    } else if (cardType === 'compile_schedule' && request.kind === 'schedule') {
      const value = request.defaultValue;
      const interaction = resolveInteractionLabels();
      answer = { kind: 'schedule', value };
      display =
        value.mode === 'none'
          ? interaction.scheduleNone
          : value.mode === 'daily'
            ? labels.daily(value.time)
            : labels.weekly(
                interaction.weekdays[value.weekday - 1],
                value.time,
              );
      if (value.mode !== 'none' && request.timezone)
        display += ` (${request.timezone})`;
    }
    if (!answer) return;
    answers[card.id] = answer;
    rows.push({
      label: labels.confirmationTitles[cardType as CompileCardType],
      value:
        (display ?? (typeof answer.value === 'string' ? answer.value : '')) ||
        labels.empty,
    });
  }
  // Every card the tool sent has a default; the destination must still not overlap a source.
  if (overlapsSource(target, sources, userId)) return;
  return { answers, rows, sources, target, skill };
}

export async function validateWikiConfirmation(
  defaults: NonNullable<ReturnType<typeof wikiConfirmation>>,
  client: OvClient,
  { requestOptions, signal, userId }: WikiConfirmationValidation,
) {
  const labels = hitlLabels();
  if (defaults.sources.some((uri) => !parseSourceUris(uri)?.length))
    throw new Error(labels.sourceCheckFailed);
  if (
    defaults.target &&
    (!parseCompileUri(defaults.target) || compileTargetError(defaults.target))
  )
    throw new Error(labels.targetCheckFailed);
  const request = { ...requestOptions, signal };
  // The skill and the destination are checked only when the tool asked for them;
  // an empty URI is not looked up.
  const [sources, skill, target] = await Promise.all([
    Promise.all(
      defaults.sources.map((uri) =>
        statCompileLocation(client, uri, request).catch(() => undefined),
      ),
    ),
    defaults.skill
      ? statCompileLocation(client, defaults.skill, request).catch(
          () => undefined,
        )
      : undefined,
    defaults.target
      ? checkDestination(client, defaults.target, requestOptions, signal)
      : undefined,
  ]);
  signal.throwIfAborted();
  if (
    sources.some(
      (source) =>
        !source?.isDirectory ||
        isSystemUri(source.uri) ||
        ['denied', 'container'].includes(source.access),
    )
  )
    throw new Error(labels.sourceCheckFailed);
  const expectsSkillDirectory = !defaults.skill.endsWith('/SKILL.md');
  if (
    defaults.skill &&
    (!skill ||
      ['denied', 'container'].includes(skill.access) ||
      skill.isDirectory !== expectsSkillDirectory)
  )
    throw new Error(labels.skillCheckFailed);
  if (!defaults.target) return;
  if (!target) throw new Error(labels.targetCheckFailed);
  if ('error' in target) throw new Error(labels[target.error]);
  const canonicalError = compileTargetError(target.uri);
  if (canonicalError) throw new Error(labels[canonicalError]);
  if (
    overlapsSource(
      target.uri,
      sources.map((source) => source!.uri),
      userId,
    )
  )
    throw new Error(labels.targetOverlap);
}
