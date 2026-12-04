import { Radio, Select, TimePicker } from '@arco-design/web-react';
import { useId, useRef } from 'react';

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
  onChange: (_schedule: CompileScheduleDraft) => void;
}) {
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
    if (value.mode === 'weekly') {
      previousWeekday.current = value.weekday;
    }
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
          className="ov-compile-schedule__choices"
          name={`${id}-frequency`}
          value={value.mode}
          disabled={disabled}
          onChange={changeMode}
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
            aria-required="true"
            aria-describedby={invalid ? `${id}-day-error` : undefined}
            status={invalid ? 'error' : undefined}
            size="large"
            disabled={disabled}
            placeholder={text.selectWeekday}
            value={value.weekday ? value.weekday : undefined}
            onChange={(days: unknown) => {
              if (typeof days === 'number')
                onChange({ ...value, weekday: days });
            }}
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
            format="HH:mm"
            disableConfirm
            allowClear={false}
            size="large"
            value={value.time}
            disabled={disabled}
            onChange={(time) => onChange({ ...value, time })}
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
            hour: hour!,
            minute: minute!,
            ...(mode === 'weekly' ? { weekday } : {}),
          },
  };
}
