import { TimePicker } from '@arco-design/web-react';
import { useState } from 'react';
import type { InteractionLabels } from './labels.js';
import type { VikingBotInteractionControlSlotProps } from './field-types.js';

export function ScheduleTimeInput({
  id,
  value,
  onChange,
  labels,
  disabled,
  timezone,
  invalid,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  labels: InteractionLabels;
  disabled: boolean;
  timezone?: string;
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
      {timezone ? (
        <span id={`${id}-timezone`} className="ov-viking-bot__interaction-sr">
          {timezone}
        </span>
      ) : null}
    </>
  );
}
