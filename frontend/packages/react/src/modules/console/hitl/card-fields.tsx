import type { VikingBotInteractionFields } from '../../../components/viking-bot/interaction/field-types.js';

import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import { retainInactiveFieldRenderer } from '../../../components/viking-bot/interaction/field-renderer.js';
import type { HitlCard } from './types.js';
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
  normalizeCompileName,
  overlapsSource,
  parseCompileUri,
  parseSourceUris,
  validCompileName,
} from './uris.js';

export function cardFields(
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
      ? (field: VikingBotInteractionControlSlotProps<string>) => (
          <SourceField
            field={field}
            scope={scope}
            suggested={suggested}
            question={title}
          />
        )
      : cardType === 'compile_target' && request.kind === 'text'
        ? (field: VikingBotInteractionControlSlotProps<string>) => (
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
          ? (field: VikingBotInteractionControlSlotProps<string>) => (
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
            ? (field: VikingBotInteractionControlSlotProps<string>) => (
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
      slots: render && { control: retainInactiveFieldRenderer(render) },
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
        if (
          cardType === 'compile_name' &&
          !validCompileName(normalizeCompileName(value))
        ) {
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
