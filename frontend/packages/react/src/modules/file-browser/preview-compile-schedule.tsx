import { Radio, Select, TimePicker } from '@arco-design/web-react';
import { useId, useRef, useState } from 'react';
import { resolveCompileScheduleWeekday } from '../../client/compile-schedule.js';
import type { FileBrowserWorkflowLabels } from './preview-workflow-types.js';
import type { Locale } from '../../shared/locale.js';

export interface CompileScheduleDraft {
  mode: 'daily' | 'weekly' | 'none';
  time: string;
  weekday?: number;
}

/** Scheduled fields retain their values when the update mode is temporarily disabled. */
export function PreviewCompileSchedule({
  value,
  text,
  locale,
  disabled,
  invalid,
  onChange,
}: {
  value: CompileScheduleDraft;
  text: FileBrowserWorkflowLabels;
  locale: Locale;
  disabled: boolean;
  invalid: boolean;
  onChange: (schedule: CompileScheduleDraft) => void;
}) {
  const [timeOpen, setTimeOpen] = useState(false);
  if (disabled && timeOpen) setTimeOpen(false);
  const id = useId();
  const dayNames = new Intl.DateTimeFormat(locale, {
    weekday: 'short',
    timeZone: 'UTC',
  });
  const previous = useRef(value);
  const previousWeekday = useRef(value.weekday);
  const changeMode = (mode: CompileScheduleDraft['mode']) => {
    const draft = value.mode === 'none' ? previous.current : value;
    previous.current = draft;
    if (value.mode === 'weekly') previousWeekday.current = value.weekday;
    const minutes = Math.floor(Math.random() * 1440);
    const time =
      draft.time ||
      `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
    onChange({
      ...draft,
      mode,
      time,
      ...(mode === 'weekly'
        ? { weekday: resolveCompileScheduleWeekday(previousWeekday.current) }
        : {}),
    });
  };
  return (
    <div className="ov-compile-schedule">
      <fieldset className="ov-compile-schedule__frequency" disabled={disabled}>
        <legend>{text.frequency}</legend>
        <Radio.Group
          name={`${id}-frequency`}
          value={value.mode}
          disabled={disabled}
          className="ov-compile-schedule__choices"
          onChange={(mode) => changeMode(mode as CompileScheduleDraft['mode'])}
        >
          {(['daily', 'weekly', 'none'] as const).map((mode) => (
            <Radio
              key={mode}
              value={mode}
              className="ov-compile-schedule__choice"
            >
              {mode === 'none' ? text.noSchedule : text[mode]}
            </Radio>
          ))}
        </Radio.Group>
      </fieldset>
      {value.mode === 'weekly' ? (
        <div className="ov-compile-schedule__field">
          <label id={`${id}-day-label`} htmlFor={`${id}-day`}>
            {text.weekday}
          </label>
          <Select
            id={`${id}-day`}
            aria-labelledby={`${id}-day-label`}
            status={invalid ? 'error' : undefined}
            size="large"
            unmountOnExit
            disabled={disabled}
            placeholder={text.selectWeekday}
            value={value.weekday}
            onChange={(weekday) =>
              onChange({ ...value, weekday: weekday as number | undefined })
            }
          >
            {Array.from({ length: 7 }, (_, index) => (
              <Select.Option key={index} value={index + 1}>
                {dayNames.format(new Date(Date.UTC(2024, 0, index + 1)))}
              </Select.Option>
            ))}
          </Select>
          {invalid ? (
            <p
              id={`${id}-day-error`}
              className="ov-file-browser-workflow__error"
              role="alert"
            >
              {text.weekdayRequired}
            </p>
          ) : null}
        </div>
      ) : null}
      {value.mode !== 'none' ? (
        <div className="ov-compile-schedule__field">
          <label htmlFor={`${id}-time`}>{text.time}</label>
          <TimePicker
            size="large"
            format="HH:mm"
            disableConfirm
            allowClear={false}
            unmountOnExit
            value={value.time || undefined}
            disabled={disabled}
            popupVisible={!disabled && timeOpen}
            triggerProps={{
              onVisibleChange: (next) => {
                if (!disabled) setTimeOpen(next);
              },
            }}
            data-field="schedule-time"
            onSelect={(time) => {
              if (time) onChange({ ...value, time });
            }}
            onChange={(time) => onChange({ ...value, time: time ?? '' })}
          />
        </div>
      ) : null}
    </div>
  );
}

export function compileScheduleFields(schedule: CompileScheduleDraft) {
  const { mode, time, weekday } = schedule;
  const [hour, minute] = time.split(':').map(Number);
  return {
    auto_update: mode !== 'none',
    update_schedule:
      mode === 'none'
        ? null
        : {
            frequency: mode,
            hour: hour,
            minute: minute,
            ...(mode === 'weekly' ? { weekday } : {}),
          },
  };
}
