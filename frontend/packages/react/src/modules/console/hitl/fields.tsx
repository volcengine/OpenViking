import type { InteractionViewProps } from '../../../components/viking-bot/interaction/types.js';

import type { Locale } from '../../../shared/locale.js';
import type { HitlCard } from './types.js';
import { compileCardTitle, hitlLabels } from './locales.js';
import { type CompilePickerScope } from './picker-fields.js';
import { type BlockedTargetRecommendation } from './target-field.js';
import {
  compileTargetError,
  findSourceOverlap,
  formatCompileUriLabel,
  overlapsSource,
  parseCompileUri,
  withoutSystemSourceUris,
} from './uris.js';
import { cardFields } from './card-fields.js';

export function presentCard(
  card: HitlCard,
  _locale: Locale,
  scope: CompilePickerScope,
  recommendations: readonly string[],
  suggested: readonly string[],
  sources: readonly string[],
  /** `kept`: the value came back from "previous", so it is the user's own and stays. */
  {
    userId,
    kept = false,
    output,
  }: { userId?: string; kept?: boolean; output?: string } = {},
): Pick<InteractionViewProps, 'request' | 'fields' | 'className'> {
  if (card.options?.createRequest) {
    return { request: card.request, fields: card.options.fields };
  }
  const title = compileCardTitle(card.cardType, card.title, output);
  const request =
    card.request.kind === 'steps'
      ? card.request
      : { ...card.request, question: title };
  if (
    card.cardType === 'compile_skill' &&
    request.kind === 'choice' &&
    !kept &&
    scope.client
  ) {
    request.defaultValue = request.options.find(
      ({ value }) => value === card.payload.suggested_value,
    )?.value;
  }
  if (
    request.kind === 'text' &&
    ((scope.client && card.cardType === 'compile_source') ||
      ['compile_name', 'compile_instruction', 'compile_target'].includes(
        card.cardType,
      ))
  )
    request.description = undefined;
  let availableRecommendations = recommendations;
  let blockedRecommendation: BlockedTargetRecommendation | undefined;
  if (card.cardType === 'compile_target' && request.kind === 'text') {
    // A value the user picked stays when they step back to it, even outside the
    // recommendations; a fresh card defaults to the first available recommendation.
    const suggested = parseCompileUri(request.defaultValue ?? '');
    const validSuggested =
      suggested && !compileTargetError(suggested) ? suggested : undefined;
    const validRecommendations = recommendations.filter((value) => {
      const uri = parseCompileUri(value);
      return uri && !compileTargetError(uri);
    });
    availableRecommendations = validRecommendations.filter(
      (uri) => !overlapsSource(uri, sources, userId),
    );
    // When every recommendation overlaps a source, keep the best hint visible
    // without treating it as an answer the user can select or submit.
    if (!availableRecommendations.length) {
      const uri =
        !kept && validSuggested && validRecommendations.includes(validSuggested)
          ? validSuggested
          : validRecommendations[0];
      const overlap = uri && findSourceOverlap(uri, sources, userId);
      if (uri && overlap) {
        blockedRecommendation = {
          uri,
          description: hitlLabels().blockedTargetSuggestion(
            formatCompileUriLabel(overlap.source),
            overlap.relation,
          ),
        };
      }
    }
    request.defaultValue = kept
      ? validSuggested || availableRecommendations[0]
      : availableRecommendations[0];
  }
  if (card.cardType === 'compile_source' && request.kind === 'text') {
    request.defaultValue = withoutSystemSourceUris(request.defaultValue ?? '');
  }
  return {
    request,
    fields: cardFields(
      card,
      scope,
      title,
      suggested,
      sources,
      availableRecommendations,
      userId,
      blockedRecommendation,
    ),
    className: `ov-viking-bot__compile-card ov-viking-bot__compile-card--${card.cardType}`,
  };
}
