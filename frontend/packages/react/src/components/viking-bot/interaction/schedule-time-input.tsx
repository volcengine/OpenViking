import { TimePicker } from '@arco-design/web-react';
import { useState } from 'react';
import type { InteractionLabels } from './labels.js';
import type { VikingBotInteractionControlSlotProps } from './field-types.js';

export function ScheduleTimeInput({
  value,
  onChange,
  labels,
  disabled,
  invalid,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  labels: InteractionLabels;
  disabled: boolean;
  invalid: boolean;
  errorId?: string;
  controlProps?: VikingBotInteractionControlSlotProps<string>['controlProps'];
}) {
  const [open, setOpen] = useState(false);
  if (disabled && open) setOpen(false);
  return (
    <>
      <TimePicker
        className="ov-viking-bot__schedule-time"
        format="HH:mm"
        disableConfirm
        allowClear={false}
        unmountOnExit
        value={value || undefined}
        disabled={disabled}
        popupVisible={!disabled && open}
        triggerProps={{
          onVisibleChange: (next) => {
            if (!disabled) setOpen(next);
          },
        }}
        status={invalid ? 'error' : undefined}
        placeholder={labels.scheduleTime}
        data-field="schedule-time"
        onSelect={(time) => {
          if (time) onChange(time);
        }}
        onChange={(time) => onChange(time ?? '')}
      />
    </>
  );
}
