import { useCallback, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Radio } from '../../../shared/primitives/radio/radio.js';
import { Input } from '../../../shared/primitives/input/input.js';
import { Button } from '../../../shared/primitives/button/button.js';
import type { ButtonProps } from '../../../shared/primitives/button/button.js';
import EditIcon from '../../../../../icons/svg/viking-bot/interaction-edit.svg?react';
import { DirectoryPicker } from './directory-picker.js';
import type { VikingBotInteractionCustomInputContext } from './types.js';
import type { Locale } from '../../../shared/locale.js';
import type { InteractionLabels } from './labels.js';
import type { VikingBotInteractionDirectoryPicker } from './directory-picker-types.js';

const editIcon = (
  <span className="ov-viking-bot__interaction-index" aria-hidden="true">
    <EditIcon className="ov-viking-bot__interaction-edit" />
  </span>
);

export function CustomChoiceAction({
  triggerRef,
  selected,
  children,
  ...props
}: Omit<ButtonProps, 'className'> & {
  triggerRef: RefObject<HTMLButtonElement | null>;
  selected: boolean;
}) {
  return (
    <Button
      {...props}
      ref={triggerRef}
      className={`ov-viking-bot__interaction-custom ov-viking-bot__interaction-picker-trigger${selected ? ' ov-viking-bot__interaction-custom--selected' : ''}`}
      aria-haspopup="dialog"
      aria-pressed={selected}
    >
      {editIcon}
      <span className="ov-viking-bot__interaction-picker-value">
        {children}
      </span>
    </Button>
  );
}

export function CustomChoiceInput({
  name,
  selected,
  value,
  config,
  labels,
  locale,
  disabled,
  invalid,
  errorId,
  onChoose,
}: {
  name: string;
  selected: boolean;
  value: string;
  config?: {
    placeholder?: string;
    open?: boolean;
    onOpen?: (_context: VikingBotInteractionCustomInputContext) => void;
    directoryPicker?: VikingBotInteractionDirectoryPicker;
  };
  labels: InteractionLabels;
  locale: Locale;
  disabled: boolean;
  invalid: boolean;
  errorId: string;
  onChoose: (_value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const focusInput = useCallback(
    (node: HTMLInputElement | null) => node?.focus(),
    [],
  );
  const current = useRef({ disabled, onChoose });
  current.current = { disabled, onChoose };
  if (config?.onOpen || config?.directoryPicker) {
    return (
      <>
        <CustomChoiceAction
          triggerRef={triggerRef}
          selected={selected}
          aria-expanded={disabled ? false : config.onOpen ? config.open : open}
          aria-label={selected ? `${labels.other}: ${value}` : labels.other}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          disabled={disabled}
          onClick={() =>
            config.onOpen
              ? config.onOpen({
                  value,
                  select: (next) => {
                    if (triggerRef.current && !current.current.disabled) {
                      current.current.onChoose(next);
                    }
                  },
                })
              : (config.directoryPicker?.onQueryChange?.(''), setOpen(true))
          }
        >
          {selected ? value : labels.other}
        </CustomChoiceAction>
        {open && !disabled && config.directoryPicker ? (
          <DirectoryPicker
            picker={config.directoryPicker}
            value={value}
            labels={labels}
            locale={locale}
            triggerRef={triggerRef}
            onClose={() => setOpen(false)}
            onConfirm={(uri) => {
              setOpen(false);
              config.directoryPicker?.onSelectionChange?.(uri);
              onChoose(uri);
            }}
          />
        ) : null}
      </>
    );
  }
  return (
    <div
      className={`ov-viking-bot__interaction-custom${selected ? ' ov-viking-bot__interaction-custom--selected' : ''}`}
    >
      <Radio
        name={name}
        checked={selected}
        disabled={disabled}
        className="ov-viking-bot__interaction-custom-choice"
        onChange={() => onChoose(value)}
      >
        {editIcon}
        <span
          className={selected ? 'ov-viking-bot__interaction-sr' : undefined}
        >
          {labels.other}
        </span>
      </Radio>
      {selected ? (
        <Input
          ref={focusInput}
          name="custom-answer"
          aria-label={labels.other}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          className="ov-viking-bot__interaction-custom-input"
          value={value}
          placeholder={config?.placeholder ?? labels.other}
          disabled={disabled}
          onChange={(event) => onChoose(event.target.value)}
        />
      ) : null}
    </div>
  );
}
