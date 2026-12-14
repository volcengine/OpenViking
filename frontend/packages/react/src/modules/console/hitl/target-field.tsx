import { useEffect, useRef } from 'react';
import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import { ChoiceInput } from '../../../components/viking-bot/interaction/choice-input.js';
import { resolveInteractionLabels } from '../../../components/viking-bot/interaction/labels.js';
import { useLocale } from '../../../shared/locale-context.js';
import { isSystemUri } from '../../../shared/resource-uri.js';
import { nameFromUri } from '../../../shared/directory-tree/rows.js';
import { hitlLabels } from './locales.js';
import { CompilePicker, type PickerScope } from './picker.js';
import { formatCompileUriLabel, parseCompileUri } from './uris.js';

export type BlockedTargetRecommendation = {
  uri: string;
  description: string;
};

/**
 * Recommendations stay one-click, and the picker is the other way in: it browses, creates a
 * child directory and checks the write permission. Typing a URI stays available so a host
 * without a filesystem client can still answer.
 */
export function TargetField({
  field,
  scope,
  question,
  recommendations = [],
  blockedRecommendation,
}: {
  field: VikingBotInteractionControlSlotProps<string>;
  scope: PickerScope;
  question: string;
  recommendations: readonly string[];
  blockedRecommendation?: BlockedTargetRecommendation;
}) {
  const locale = useLocale();
  const labels = hitlLabels();
  const manual = useRef(false);
  // Clear forbidden restored values; edits in the manual fallback retain the
  // original namespace validation feedback.
  const value = !manual.current && isSystemUri(field.value) ? '' : field.value;
  const {
    value: fieldValue,
    disabled: fieldDisabled,
    onChange: changeField,
  } = field;
  useEffect(() => {
    if (value !== fieldValue && !fieldDisabled) changeField(value);
  }, [value, fieldValue, fieldDisabled, changeField]);

  return (
    <div className="ov-viking-bot__compile-target">
      <ChoiceInput
        controlProps={field.controlProps}
        request={{
          kind: 'choice',
          question,
          options: (blockedRecommendation
            ? [blockedRecommendation.uri]
            : recommendations
          ).map((uri) => ({
            value: uri,
            label: labels.saveToDirectory(formatCompileUriLabel(uri)),
            ...(uri === blockedRecommendation?.uri
              ? { description: blockedRecommendation.description }
              : {}),
          })),
          customOption: { placeholder: labels.customDirectory },
        }}
        value={value}
        isOptionDisabled={(uri) => uri === blockedRecommendation?.uri}
        optionTooltip={formatCompileUriLabel}
        formatCustomValue={(uri) =>
          labels.saveToDirectory(formatCompileUriLabel(uri))
        }
        renderCustomPicker={
          scope.client
            ? ({ value, triggerRef, onCancel, onConfirm }) => {
                const uri = parseCompileUri(value);
                return (
                  <CompilePicker
                    mode="target"
                    question={question}
                    initial={
                      uri
                        ? [{ uri, name: nameFromUri(uri), type: 'directory' }]
                        : []
                    }
                    scope={scope}
                    triggerRef={triggerRef}
                    onCancel={onCancel}
                    onConfirm={([entry]) => {
                      if (entry) onConfirm(entry.uri);
                    }}
                  />
                );
              }
            : undefined
        }
        labels={{
          ...resolveInteractionLabels(),
          other: labels.customDirectory,
        }}
        locale={locale}
        disabled={field.disabled}
        invalid={Boolean(field.error)}
        errorId={field.controlProps['aria-describedby'] ?? ''}
        onChange={(next) => {
          if (!scope.client) manual.current = true;
          field.onChange(next);
        }}
      />
    </div>
  );
}
