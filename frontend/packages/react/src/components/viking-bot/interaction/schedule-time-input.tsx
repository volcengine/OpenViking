import { TimePicker } from '@arco-design/web-react';

import type { InteractionLabels } from './labels.js';
import type { VikingBotInteractionFieldContext } from './field-types.js';

export function ScheduleTimeInput({
  id,
  value,
  onChange,
  labels,
  disabled,
  timezone,
  invalid,
  errorId,
  controlProps,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  labels: InteractionLabels;
  disabled: boolean;
  timezone?: string;
  invalid: boolean;
  errorId?: string;
  controlProps?: VikingBotInteractionFieldContext<string>['controlProps'];
}) {
  return (
    <>
      <div
        id={id}
        role="group"
        aria-label={labels.scheduleTime}
        aria-labelledby={controlProps?.['aria-labelledby']}
        aria-invalid={invalid || undefined}
        aria-describedby={
          [
            timezone ? `${id}-timezone` : '',
            controlProps?.['aria-describedby'] ?? (invalid ? errorId : ''),
          ]
            .filter(Boolean)
            .join(' ') || undefined
        }
      >
        <TimePicker
          format="HH:mm"
          disableConfirm
          allowClear={false}
          value={value}
          onChange={(next) => onChange(next ?? '')}
          disabled={disabled}
          status={invalid ? 'error' : undefined}
        />
      </div>
      {timezone ? (
        <span id={`${id}-timezone`} className="ov-viking-bot__interaction-sr">
          {timezone}
        </span>
      ) : null}
    </>
  );
}
