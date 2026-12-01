import type {
  VikingBotInteractionFields,
  VikingBotInteractionProps,
} from '../../../components/viking-bot/index.js';
import type { VikingBotInteractionFieldContext } from '../../../components/viking-bot/interaction/field-types.js';
import { retainInactiveFieldRenderer } from '../../../components/viking-bot/interaction/field-renderer.js';
import {
  FieldError,
  SourceUriHint,
  TargetPermissionHint,
} from './field-hints.js';
import type { Locale } from '../../../shared/locale.js';
import type { HitlCard } from './types.js';
import { hitlLabels, type CompileCardType } from './locales.js';
import { SourceField, type CompilePickerScope } from './picker-fields.js';
import { SkillField } from './skill-field.js';
import { TargetField } from './target-field.js';
import { checkDestination } from './directory-validation.js';
import {
  compileTargetError,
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
  userId?: string,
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
          <SourceField field={field} scope={scope} suggested={suggested} />
        )
      : cardType === 'compile_target' && request.kind === 'text'
        ? (field: VikingBotInteractionFieldContext<string>) => (
            <TargetField field={field} scope={scope} />
          )
        : cardType === 'compile_skill' &&
            request.kind === 'choice' &&
            scope.client
          ? (field: VikingBotInteractionFieldContext<string>) => (
              <SkillField field={field} scope={scope} request={request} />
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
      ...(cardType === 'compile_target'
        ? { description: <TargetPermissionHint /> }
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
        if (singleUri && !path) {
          return <FieldError code="uriInvalid" />;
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
  locale: Locale,
  scope: CompilePickerScope,
  recommendations: readonly string[],
  suggested: readonly string[],
  sources: readonly string[],
  /** `kept`: the value came back from "previous", so it is the user's own and stays. */
  { userId, kept = false }: { userId?: string; kept?: boolean } = {},
): Pick<VikingBotInteractionProps, 'request' | 'fields' | 'className'> {
  if (card.options?.createRequest) {
    return { request: card.request, fields: card.options.fields };
  }
  const labels = hitlLabels(locale);
  const title =
    card.cardType === 'compile_schedule'
      ? labels.wikiScheduleTitle
      : card.cardType === 'compile_skill' && scope.client
        ? labels.wikiSkillPickerTitle
        : (labels.titles[card.cardType as CompileCardType] ?? card.title);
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
    request.initialValue =
      request.options.find(
        ({ value }) => value === card.payload.suggested_value,
      )?.value ??
      (request.options.length === 1 ? request.options[0]?.value : undefined);
  }
  if (card.cardType === 'compile_target' && request.kind === 'text') {
    // A value the user picked stays when they step back to it, even outside the
    // recommendations; otherwise the card follows the recommended directory, which
    // is what changes when the output type does.
    const suggested = parseCompileUri(request.initialValue ?? '');
    const validSuggested =
      suggested && !compileTargetError(suggested) ? suggested : undefined;
    const recommended = recommendations.find((value) => {
      const uri = parseCompileUri(value);
      return uri && !compileTargetError(uri);
    });
    request.initialValue = kept
      ? validSuggested || recommended
      : validSuggested && recommendations.includes(validSuggested)
        ? validSuggested
        : recommended;
    request.description = undefined;
  }
  if (card.cardType === 'compile_source' && request.kind === 'text') {
    request.initialValue = withoutSystemSourceUris(request.initialValue ?? '');
  }
  return {
    request,
    fields: cardFields(card, scope, title, suggested, sources, userId),
    className: `ov-viking-bot__compile-card ov-viking-bot__compile-card--${card.cardType}`,
  };
}
