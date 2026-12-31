import { Radio, Select } from '@arco-design/web-react';
import { useId, useRef, useState } from 'react';
import { resolveCompileScheduleWeekday } from '../../../client/compile-schedule.js';
import { InteractionField } from './interaction-field.js';
import type { VikingBotInteractionFields } from './field-types.js';
import type { FieldErrors } from './field-validation.js';
import { ScheduleTimeInput } from './schedule-time-input.js';
import { defaultScheduleTime, type FormError } from './form-value.js';
import type { InteractionLabels } from './labels.js';
import type {
  VikingBotInteractionRequest,
  VikingBotScheduleValue,
} from './types.js';

export function ScheduleInput({
  request,
  value,
  labels,
  disabled,
  invalid,
  fields,
  fieldErrors,
  onChange,
}: {
  request: Extract<VikingBotInteractionRequest, { kind: 'schedule' }>;
  value: VikingBotScheduleValue;
  labels: InteractionLabels;
  disabled: boolean;
  invalid?: FormError;
  fields?: VikingBotInteractionFields;
  fieldErrors?: FieldErrors;
  onChange: (value: VikingBotScheduleValue) => void;
}) {
  const id = useId();
  const [weekdayOpen, setWeekdayOpen] = useState(false);
  if (disabled && weekdayOpen) setWeekdayOpen(false);
  const previous = useRef({
    time: value.mode === 'none' ? '' : value.time,
    weekday: resolveCompileScheduleWeekday(
      value.mode === 'weekly' ? value.weekday : undefined,
    ),
  });
  const change = (next: VikingBotScheduleValue) => {
    if (disabled) return;
    onChange(next);
  };
  const changeMode = (mode: VikingBotScheduleValue['mode']) => {
    if (disabled) return;
    if (value.mode !== 'none') previous.current.time = value.time;
    if (value.mode === 'weekly') previous.current.weekday = value.weekday;
    if (mode === 'none') return change({ mode });
    const time = previous.current.time || defaultScheduleTime();
    change(
      mode === 'daily'
        ? { mode, time }
        : { mode, time, weekday: previous.current.weekday },
    );
  };
  const modes = [
    ['daily', labels.scheduleDaily],
    ['weekly', labels.scheduleWeekly],
    ['none', labels.scheduleNone],
  ] as const;
  const weekdays = labels.weekdays.map((label, index) => ({
    value: index + 1,
    label,
  }));
  return (
    <div className="ov-viking-bot__schedule" data-mode={value.mode}>
      <InteractionField
        id={`${id}-mode`}
        label={labels.scheduleFrequency}
        group
        config={fields?.mode}
        value={value.mode}
        onChange={changeMode}
        disabled={disabled}
        error={fieldErrors?.mode}
      >
        {(field) => (
          <div
            {...field}
            role="radiogroup"
            className="ov-viking-bot__schedule-modes"
          >
            <Radio.Group
              name={`${id}-mode`}
              value={value.mode}
              disabled={disabled}
              className="ov-viking-bot__schedule-modes"
              onChange={(mode) =>
                changeMode(mode as VikingBotScheduleValue['mode'])
              }
            >
              {modes.map(([mode, label]) => (
                <Radio
                  key={mode}
                  className="ov-viking-bot__schedule-mode"
                  value={mode}
                >
                  {label}
                </Radio>
              ))}
            </Radio.Group>
          </div>
        )}
      </InteractionField>
      <div className="ov-viking-bot__schedule-time-controls">
        {value.mode === 'weekly' ? (
          <InteractionField
            id={`${id}-weekday`}
            label={labels.scheduleWeekday}
            config={fields?.weekday}
            value={value.weekday}
            onChange={(weekday) => change({ ...value, weekday })}
            disabled={disabled}
            error={
              invalid === 'weekdayRequired'
                ? labels.weekdayRequired
                : fieldErrors?.weekday
            }
          >
            {(field) => (
              <Select
                id={field.id}
                aria-labelledby={field['aria-labelledby']}
                aria-describedby={field['aria-describedby']}
                aria-invalid={field['aria-invalid']}
                status={field['aria-invalid'] ? 'error' : undefined}
                unmountOnExit
                className="ov-viking-bot__schedule-weekday"
                value={value.weekday}
                popupVisible={!disabled && weekdayOpen}
                onVisibleChange={(next) => {
                  if (!disabled) setWeekdayOpen(next);
                }}
                dropdownRender={(menu) =>
                  !disabled && weekdayOpen ? menu : null
                }
                onChange={(selected) =>
                  change({
                    ...value,
                    weekday: selected as typeof value.weekday,
                  })
                }
                disabled={disabled}
              >
                {weekdays.map((option) => (
                  <Select.Option key={option.value} value={option.value}>
                    {option.label}
                  </Select.Option>
                ))}
              </Select>
            )}
          </InteractionField>
        ) : null}
        {value.mode !== 'none' ? (
          <InteractionField
            id={`${id}-time`}
            label={
              request.timezone
                ? `${labels.scheduleTime} (${request.timezone})`
                : labels.scheduleTime
            }
            config={fields?.time}
            value={value.time}
            onChange={(time) => change({ ...value, time })}
            disabled={disabled}
            error={
              invalid === 'timeInvalid' ? labels.timeInvalid : fieldErrors?.time
            }
          >
            {(field) => (
              <ScheduleTimeInput
                controlProps={field}
                id={field.id}
                value={value.time}
                disabled={disabled}
                labels={labels}
                invalid={Boolean(field['aria-invalid'])}
                errorId={field['aria-describedby']}
                onChange={(time) => change({ ...value, time })}
              />
            )}
          </InteractionField>
        ) : null}
      </div>
    </div>
  );
}
