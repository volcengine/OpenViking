import { useId, useState } from 'react';
import { ChoiceOption } from './choice-option.js';
import { CustomChoiceInput } from './custom-choice-input.js';
import type { VikingBotInteractionFieldContext } from './field-types.js';
import type { Locale } from '../../../shared/locale.js';
import type { InteractionLabels } from './labels.js';
import type { VikingBotInteractionRequest } from './types.js';

interface Props {
  controlProps?: VikingBotInteractionFieldContext<string>['controlProps'];
  request: Extract<VikingBotInteractionRequest, { kind: 'choice' | 'repair' }>;
  value?: string;
  optionTooltip?: (_value: string) => string;
  labels: InteractionLabels;
  locale: Locale;
  disabled: boolean;
  invalid: boolean;
  errorId: string;
  onChange: (_value: string) => void;
}

export function ChoiceInput({
  request,
  controlProps,
  value,
  optionTooltip,
  labels,
  locale,
  disabled,
  invalid,
  errorId,
  onChange,
}: Props) {
  const id = useId();
  const [custom, setCustom] = useState(false);
  const [customText, setCustomText] = useState('');
  const options = request.options.map((option) => ({
    ...option,
    value: 'value' in option ? option.value : option.id,
  }));
  const allowCustom = request.kind === 'choice' && request.allowCustomInput;
  // A value outside the options — a directory the user typed, restored by
  // "previous" — belongs to the custom entry, so that entry shows it. It also
  // stands in for the draft, so picking a suggestion and coming back to "other"
  // does not blank the input.
  const outside =
    value !== undefined && !options.some((option) => option.value === value)
      ? value
      : undefined;
  const customValue = outside ?? customText;
  return (
    <div
      {...controlProps}
      className="ov-viking-bot__interaction-choices"
      role="radiogroup"
      aria-label={
        typeof request.question === 'string' ? request.question : labels.answer
      }
      aria-invalid={invalid || undefined}
      aria-describedby={
        controlProps?.['aria-describedby'] ?? (invalid ? errorId : undefined)
      }
    >
      {options.map((option, index) => (
        <ChoiceOption
          key={option.value}
          option={option}
          index={index}
          name={id}
          checked={!custom && value === option.value}
          disabled={disabled}
          tooltip={optionTooltip?.(option.value)}
          onSelect={() => {
            setCustom(false);
            onChange(option.value);
          }}
        />
      ))}
      {allowCustom ? (
        <CustomChoiceInput
          name={id}
          key={String(disabled)}
          selected={custom || outside !== undefined}
          value={customValue}
          labels={labels}
          locale={locale}
          disabled={disabled}
          invalid={invalid}
          errorId={errorId}
          config={typeof allowCustom === 'object' ? allowCustom : undefined}
          onChoose={(text) => {
            setCustom(true);
            setCustomText(text);
            onChange(text);
          }}
        />
      ) : null}
    </div>
  );
}
