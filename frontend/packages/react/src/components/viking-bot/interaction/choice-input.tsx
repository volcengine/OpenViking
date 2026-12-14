import { useId, useState } from 'react';
import { ChoiceOption } from './choice-option.js';
import {
  CustomChoiceInput,
  type RenderCustomChoicePicker,
} from './custom-choice-input.js';
import type { VikingBotInteractionControlSlotProps } from './field-types.js';
import type { Locale } from '../../../shared/locale.js';
import type { InteractionLabels } from './labels.js';
import type { VikingBotInteractionRequest } from './types.js';

interface Props {
  controlProps?: VikingBotInteractionControlSlotProps<string>['controlProps'];
  request: Extract<VikingBotInteractionRequest, { kind: 'choice' | 'repair' }>;
  value?: string;
  optionTooltip?: (_value: string) => string;
  isOptionDisabled?: (_value: string) => boolean;
  renderCustomPicker?: RenderCustomChoicePicker;
  formatCustomValue?: (_value: string) => string;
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
  isOptionDisabled,
  renderCustomPicker,
  formatCustomValue,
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
  const options = request.options.map((option) => {
    const value = 'value' in option ? option.value : option.id;
    return { ...option, value, unavailable: isOptionDisabled?.(value) };
  });
  const allowCustom = request.kind === 'choice' && request.customOption;
  // A value outside the options — a directory the user typed, restored by
  // "previous" — belongs to the custom entry, so that entry shows it. It also
  // stands in for the draft, so picking a suggestion and coming back to "other"
  // does not blank the input.
  const outside =
    value !== undefined &&
    !options.some((option) => option.value === value && !option.unavailable)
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
          checked={!custom && value === option.value && !option.unavailable}
          disabled={disabled || Boolean(option.unavailable)}
          tooltip={optionTooltip?.(option.value)}
          onSelect={() => {
            setCustomText(customValue);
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
          renderPicker={renderCustomPicker}
          formatValue={formatCustomValue}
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
