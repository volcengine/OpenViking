import { Select } from '@arco-design/web-react';

import type { ExperienceViewLabels } from './types.js';

/** 可选区间：天数（`0` 表示不限时间）与对应的文案键。 Day count and its label key. */
const OPTIONS = [
  { days: 3, key: 'day3' },
  { days: 7, key: 'week' },
  { days: 30, key: 'month' },
  { days: 0, key: 'all' },
] as const;

export function ExperienceTimeRange({
  days,
  labels: t,
  onChange,
}: {
  days: number;
  labels: ExperienceViewLabels;
  onChange: (_days: number) => void;
}) {
  const current = OPTIONS.find((option) => option.days === days) ?? OPTIONS[1];
  return (
    <Select
      value={current.days}
      bordered={false}
      size="small"
      unmountOnExit
      onChange={(next) => {
        if (typeof next === 'number') onChange(next);
      }}
      triggerProps={{
        autoAlignPopupWidth: false,
        className: 'ov-experience-dashboard__range-popover',
      }}
      dropdownMenuClassName="ov-experience-dashboard__range-menu"
      className="ov-experience-dashboard__range-trigger"
      aria-label={t.range}
    >
      {OPTIONS.map((option) => (
        <Select.Option
          key={option.days}
          value={option.days}
          className="ov-experience-dashboard__range-option"
        >
          {t[option.key]}
        </Select.Option>
      ))}
    </Select>
  );
}
