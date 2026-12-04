import type {
  VikingBotInteractionFields,
  VikingBotInteractionProps,
} from '../../../components/viking-bot/index.js';
import type { VikingBotInteractionFieldContext } from '../../../components/viking-bot/interaction/field-types.js';
import { retainInactiveFieldRenderer } from '../../../components/viking-bot/interaction/field-renderer.js';
import type { Locale } from '../../../shared/locale.js';
import type { HitlCard } from './types.js';
import { compileCardTitle, hitlLabels } from './locales.js';
import { FieldError, SourceUriHint } from './field-errors.js';
import { SourceField, type CompilePickerScope } from './picker-fields.js';
import { SkillField } from './skill-field.js';
import {
  TargetField,
  type BlockedTargetRecommendation,
} from './target-field.js';
import { CompileTextField } from './text-field.js';
import { checkDestination } from './directory-validation.js';
import { checkCompileSelection } from './selection-validation.js';
import {
  compileTargetError,
  findSourceOverlap,
  formatCompileUriLabel,
  overlapsSource,
  parseCompileUri,
  parseSourceUris,
  validCompileName,
  withoutSystemSourceUris,
} from './uris.js';

function cardFields(
  card: HitlCard,
  scope: CompilePickerScope,
  title: string,
  suggested: readonly string[],
  sources: readonly string[],
  recommendations: readonly string[],
  userId?: string,
  blockedRecommendation?: BlockedTargetRecommendation,
): VikingBotInteractionFields | undefined {
  const fields = card.options?.fields;
  if (card.options?.createRequest || card.request.kind === 'schedule') {
    return fields;
  }
  const { cardType, request } = card;
  const uri = ['compile_source', 'compile_target', 'compile_skill'].includes(
    cardType,
  );
  const required = uri || cardType === 'compile_name';
  const hideFieldLabel =
    (cardType === 'compile_skill' && Boolean(scope.client)) ||
    (request.kind === 'text' &&
      [
        'compile_source',
        'compile_name',
        'compile_target',
        'compile_instruction',
      ].includes(cardType));
  const render =
    cardType === 'compile_source' && request.kind === 'text' && scope.client
      ? (field: VikingBotInteractionFieldContext<string>) => (
          <SourceField
            field={field}
            scope={scope}
            suggested={suggested}
            question={title}
          />
        )
      : cardType === 'compile_target' && request.kind === 'text'
        ? (field: VikingBotInteractionFieldContext<string>) => (
            <TargetField
              field={field}
              scope={scope}
              question={title}
              recommendations={recommendations}
              blockedRecommendation={blockedRecommendation}
            />
          )
        : cardType === 'compile_skill' &&
            request.kind === 'choice' &&
            scope.client
          ? (field: VikingBotInteractionFieldContext<string>) => (
              <SkillField
                field={field}
                scope={scope}
                request={request}
                question={title}
              />
            )
          : (cardType === 'compile_name' ||
                cardType === 'compile_instruction') &&
              request.kind === 'text'
            ? (field: VikingBotInteractionFieldContext<string>) => (
                <CompileTextField
                  field={field}
                  question={title}
                  description={request.description}
                  multiline={cardType === 'compile_instruction'}
                />
              )
            : undefined;
  return {
    ...fields,
    value: {
      ...(hideFieldLabel
        ? {
            label: (
              <span className="ov-viking-bot__interaction-sr">{title}</span>
            ),
          }
        : {}),
      render: render && retainInactiveFieldRenderer(render),
      ...(cardType === 'compile_source' && !scope.client
        ? {
            description: <SourceUriHint />,
          }
        : {}),
      ...fields?.value,
      validate: async (value, answer, context) => {
        if (required && !value.trim()) {
          return <FieldError code="required" />;
        }
        if (cardType === 'compile_name' && !validCompileName(value)) {
          return <FieldError code="nameInvalid" />;
        }
        if (cardType === 'compile_source' && !parseSourceUris(value)?.length) {
          return <FieldError code="uriInvalid" />;
        }
        const singleUri =
          cardType === 'compile_target' || cardType === 'compile_skill';
        const path = singleUri ? parseCompileUri(value) : undefined;
        if (singleUri && !path) return <FieldError code="uriInvalid" />;
        if (
          scope.client &&
          (cardType === 'compile_source' || cardType === 'compile_skill')
        ) {
          const code = await checkCompileSelection(
            scope,
            cardType,
            value,
            context.signal,
          );
          if (code) return <FieldError code={code} />;
        }
        if (cardType === 'compile_target' && path) {
          const namespaceError = compileTargetError(path);
          if (namespaceError) {
            return <FieldError code={namespaceError} />;
          }
          if (overlapsSource(path, sources, userId)) {
            return <FieldError code="targetOverlap" />;
          }
          if (scope.client) {
            const checked = await checkDestination(
              scope.client,
              path,
              scope.requestOptions,
              context.signal,
            );
            if (checked && 'error' in checked) {
              return <FieldError code={checked.error} />;
            }
            const checkedNamespaceError =
              checked && compileTargetError(checked.uri);
            if (checkedNamespaceError) {
              return <FieldError code={checkedNamespaceError} />;
            }
            if (checked && overlapsSource(checked.uri, sources, userId)) {
              return <FieldError code="targetOverlap" />;
            }
          }
        }
        return fields?.value?.validate?.(value, answer, context);
      },
    },
  };
}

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
): Pick<VikingBotInteractionProps, 'request' | 'fields' | 'className'> {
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
    request.initialValue = request.options.find(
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
    const suggested = parseCompileUri(request.initialValue ?? '');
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
    request.initialValue = kept
      ? validSuggested || availableRecommendations[0]
      : availableRecommendations[0];
  }
  if (card.cardType === 'compile_source' && request.kind === 'text') {
    request.initialValue = withoutSystemSourceUris(request.initialValue ?? '');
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
