import { useEffect, useRef, useState } from 'react';
import type { VikingBotInteractionFieldContext } from '../../../components/viking-bot/interaction/field-types.js';
import { ChevronRightIcon, FolderIcon } from '../../../icons/index.js';
import { useLocale } from '../../../shared/locale-context.js';
import { Button } from '../../../shared/primitives/button/button.js';
import { Input } from '../../../shared/primitives/input/input.js';
import { isSystemUri } from '../../../shared/resource-uri.js';
import { hitlLabels } from './locales.js';
import { CompilePicker, type PickerScope } from './picker.js';
import { formatCompileUriLabel, parseCompileUri } from './uris.js';

/**
 * Recommendations stay one-click, and the picker is the other way in: it browses, creates a
 * child directory and checks the write permission. Typing a URI stays available so a host
 * without a filesystem client can still answer.
 */
export function TargetField({
  field,
  scope,
}: {
  field: VikingBotInteractionFieldContext<string>;
  scope: PickerScope;
}) {
  const labels = hitlLabels(useLocale());
  const trigger = useRef<HTMLButtonElement>(null);
  const manualInput = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [manual, setManual] = useState(false);
  // Focus the input the user asked to reveal once it is mounted.
  // The input is not available in the click handler and owns no subscription.
  useEffect(() => {
    if (manual) manualInput.current?.focus();
  }, [manual]);
  const { value: fieldValue, disabled, onChange } = field;
  const value = isSystemUri(fieldValue) ? '' : fieldValue;
  const uri = parseCompileUri(value);
  const label = value ? formatCompileUriLabel(value) : labels.chooseDirectory;
  // Clear forbidden restored selections while preserving manual validation feedback.
  useEffect(() => {
    if (!manual && value !== fieldValue && !disabled) {
      onChange(value);
    }
  }, [manual, value, fieldValue, disabled, onChange]);
  const choose = (value: string) => {
    field.onChange(value);
    setManual(false);
    setOpen(false);
  };

  return (
    <div className="ov-viking-bot__compile-target">
      <Button
        {...(!manual ? field.controlProps : {})}
        ref={trigger}
        type="outline"
        className="ov-viking-bot__directory-trigger"
        aria-label={labels.titles.compile_target}
        aria-haspopup={scope.client ? 'dialog' : undefined}
        aria-expanded={scope.client ? open && !field.disabled : undefined}
        disabled={field.disabled}
        onClick={() => {
          if (scope.client) {
            setOpen(true);
          } else if (manual) {
            manualInput.current?.focus();
          } else {
            setManual(true);
          }
        }}
      >
        <FolderIcon width={14} height={14} aria-hidden="true" />
        <span title={value || undefined}>{label}</span>
        <ChevronRightIcon width={18} height={18} aria-hidden="true" />
      </Button>
      {manual && (
        <Input
          {...field.controlProps}
          ref={manualInput}
          name="custom-answer"
          aria-label={labels.customDirectory}
          placeholder={labels.customDirectory}
          disabled={field.disabled}
          value={field.value}
          onChange={(event) => field.onChange(event.currentTarget.value)}
        />
      )}
      {open && !field.disabled && (
        <CompilePicker
          mode="target"
          initial={uri ? [{ uri, name: label, type: 'directory' }] : []}
          scope={scope}
          triggerRef={trigger}
          onCancel={() => setOpen(false)}
          onConfirm={([entry]) => {
            if (entry) {
              choose(entry.uri);
            }
          }}
        />
      )}
    </div>
  );
}
