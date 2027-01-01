import { Select } from '@arco-design/web-react';

import type { WikiConflict, WikiDashboardLabels } from './types.js';

type Severity = WikiConflict['severity'] | 'all';
const values: readonly Severity[] = ['all', 'high', 'medium', 'low'];

export function WikiSeverityFilter({
  value,
  onChange,
  labels: t,
}: {
  value: Severity;
  onChange: (value: Severity) => void;
  labels: WikiDashboardLabels;
}) {
  return (
    <Select
      value={value}
      bordered={false}
      size="small"
      unmountOnExit
      onChange={(next) => {
        if (next !== undefined) onChange(next as Severity);
      }}
      triggerProps={{
        autoAlignPopupWidth: false,
        className: 'ov-wiki-dashboard__severity-popover',
      }}
      dropdownMenuClassName="ov-wiki-dashboard__severity-menu"
      aria-label={`${t.severity}: ${t[value]}`}
      className="ov-wiki-dashboard__severity-filter"
      renderFormat={() => (
        <>
          <span>{t.severity}</span>
          <span className="ov-wiki-dashboard__filter-value">{t[value]}</span>
        </>
      )}
    >
      {values.map((severity) => (
        <Select.Option key={severity} value={severity}>
          {t[severity]}
        </Select.Option>
      ))}
    </Select>
  );
}
