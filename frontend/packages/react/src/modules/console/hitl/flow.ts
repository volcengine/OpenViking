import type { VikingBotInteractionAnswer } from '../../../components/viking-bot/interaction/types.js';

import {
  compileTargetError,
  formatCompileUriLabel,
  normalizeCompileName,
  parseCompileUri,
  parseSourceUris,
} from './uris.js';
import type { HitlCard, HitlGroup } from './types.js';
import { requestedOutput, type CompileContext } from './compile-context.js';

type Answers = Readonly<Record<string, VikingBotInteractionAnswer>>;

export function clarificationFlow(
  group: HitlGroup,
  answers: Answers,
  previous: CompileContext = {},
) {
  const output = requestedOutput(group, answers, previous);
  const tail = ['compile_instruction', 'compile_schedule'];
  const cards = [
    ...group.cards.filter(
      (card) => card.options?.createRequest || !tail.includes(card.cardType),
    ),
    ...tail.flatMap((type) =>
      group.cards.filter(
        (card) => !card.options?.createRequest && card.cardType === type,
      ),
    ),
  ];
  const target = cards.findIndex(
    (card) =>
      !card.options?.createRequest && card.cardType === 'compile_target',
  );
  if (target !== -1) {
    // The destination uses the confirmed output type, task name and source directories.
    const dependencies = cards.splice(target + 1);
    const beforeTarget: HitlCard[] = [];
    const afterTarget: HitlCard[] = [];
    for (const card of dependencies) {
      const required =
        !card.options?.createRequest &&
        (card.cardType === 'compile_name' ||
          card.cardType === 'compile_source' ||
          card.cardType === 'compile_output_type');
      (required ? beforeTarget : afterTarget).push(card);
    }
    cards.splice(target, 0, ...beforeTarget);
    cards.push(...afterTarget);
  }
  return { cards, output };
}

export function confirmedSources(group: HitlGroup, answers: Answers) {
  return group.cards.flatMap((card) => {
    if (
      card.cardType !== 'compile_source' ||
      card.options?.createRequest ||
      card.options?.serialize
    )
      return [];
    const answer = answers[card.id];
    return answer?.kind === 'text' ? (parseSourceUris(answer.value) ?? []) : [];
  });
}

function outputSuffix(output?: string) {
  if (output === 'markdown' || output === 'daily_report')
    return '_daily_report';
  if (output === 'wiki' || output === 'report') return `_${output}`;
  return '';
}

export function outputDirectories(
  card: HitlCard,
  group: HitlGroup,
  answers: Answers,
  output?: string,
  userId?: string,
  previous: CompileContext = {},
) {
  if (card.cardType !== 'compile_target' || card.request.kind !== 'text')
    return [];
  const name = group.cards.find((item) => item.cardType === 'compile_name');
  const answer = name && answers[name.id];
  const stem =
    answer?.kind === 'text'
      ? normalizeCompileName(answer.value)
      : normalizeCompileName(previous.name ?? '');
  const suffix = outputSuffix(output);
  const path =
    suffix && stem && stem !== '.' && stem !== '..' && !/[\\/]/.test(stem)
      ? '/' + stem + (stem.endsWith(suffix) ? '' : suffix)
      : '';
  const personal = userId
    ? `viking://user/${userId}/resources`
    : 'viking://~/resources';
  const suggested = parseCompileUri(card.request.defaultValue ?? '');
  const type = group.cards.find(
    ({ cardType }) => cardType === 'compile_output_type',
  );
  const suggestedType =
    type?.request.kind === 'choice' ? type.request.defaultValue : undefined;
  const chosenType = type && answers[type.id];
  const chosenSuffix =
    chosenType?.kind === 'choice' ? outputSuffix(chosenType.value) : '';
  const suggestedSuffix = outputSuffix(suggestedType);
  const mismatch =
    chosenSuffix && suggestedSuffix && chosenSuffix !== suggestedSuffix;
  const existing =
    suggested && !mismatch && !compileTargetError(suggested)
      ? suggested
      : undefined;
  const generated = path
    ? [`viking://resources${path}`, `${personal}${path}`]
    : [];
  const personalAlias = userId ? `viking://user/${userId}/` : undefined;
  const comparisonLabel = (uri: string) =>
    formatCompileUriLabel(
      personalAlias && uri.startsWith('viking://~/')
        ? personalAlias + uri.slice('viking://~/'.length)
        : uri,
    );
  // A confirmed task name supplies the public and personal recommendations.
  // Keep the original URI for an equivalent path, without adding a third option.
  const candidates = generated.length
    ? generated.map((uri) =>
        existing && comparisonLabel(uri) === comparisonLabel(existing)
          ? existing
          : uri,
      )
    : existing
      ? [existing]
      : [];
  return [...new Set(candidates)].filter((uri) => parseCompileUri(uri));
}
