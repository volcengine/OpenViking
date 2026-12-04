import { Radio, Input, Button, type ButtonProps } from '@arco-design/web-react';
import { useCallback, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';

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

export type RenderCustomChoicePicker = (props: {
  value: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: (value: string) => void;
}) => ReactNode;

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
  renderPicker,
  formatValue,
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
  renderPicker?: RenderCustomChoicePicker;
  formatValue?: (_value: string) => string;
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
  if (renderPicker || config?.onOpen || config?.directoryPicker) {
    const picked = selected && Boolean(value);
    const pickedLabel = formatValue?.(value) ?? value;
    const onCancel = () => setOpen(false);
    const onConfirm = (uri: string) => {
      config?.directoryPicker?.onSelectionChange?.(uri);
      setOpen(false);
      onChoose(uri);
    };
    return (
      <>
        <CustomChoiceAction
          triggerRef={triggerRef}
          selected={picked}
          aria-expanded={disabled ? false : config?.onOpen ? config.open : open}
          aria-label={picked ? `${labels.other}: ${value}` : labels.other}
          title={picked ? pickedLabel : undefined}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          disabled={disabled}
          onClick={() =>
            config?.onOpen
              ? config.onOpen({
                  value,
                  select: (next) => {
                    if (triggerRef.current && !current.current.disabled) {
                      current.current.onChoose(next);
                    }
                  },
                })
              : (config?.directoryPicker?.onQueryChange?.(''), setOpen(true))
          }
        >
          {picked ? pickedLabel : labels.other}
        </CustomChoiceAction>
        {open && !disabled
          ? renderPicker
            ? renderPicker({ value, triggerRef, onCancel, onConfirm })
            : config?.directoryPicker && (
                <DirectoryPicker
                  picker={config.directoryPicker}
                  value={value}
                  labels={labels}
                  locale={locale}
                  triggerRef={triggerRef}
                  onClose={onCancel}
                  onConfirm={onConfirm}
                />
              )
          : null}
      </>
    );
  }
  return (
    <div
      className={`ov-viking-bot__interaction-custom${selected ? ' ov-viking-bot__interaction-custom--selected' : ''}`}
    >
      <Radio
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
          ref={(control) => focusInput(control?.dom ?? null)}
          name="custom-answer"
          aria-label={labels.other}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          className="ov-viking-bot__interaction-custom-input"
          value={value}
          placeholder={config?.placeholder ?? labels.other}
          disabled={disabled}
          onChange={(value) => onChoose(value)}
        />
      ) : null}
    </div>
  );
}
