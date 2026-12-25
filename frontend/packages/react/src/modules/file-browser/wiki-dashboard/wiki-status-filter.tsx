import { Select } from '@arco-design/web-react';
import type { WikiConflict, WikiDashboardLabels } from './types.js';

type Status = WikiConflict['state'] | 'all';
const values: readonly Status[] = ['all', 'unfixed', 'fixed'];

export function WikiStatusFilter({
  value,
  onChange,
  labels: t,
}: {
  value: Status;
  onChange: (value: Status) => void;
  labels: Required<WikiDashboardLabels>;
}) {
  const label = (status: Status) =>
    status === 'unfixed' ? t.pendingLabel : t[status];
  return (
    <Select
      value={value}
      bordered={false}
      size="small"
      unmountOnExit
      onChange={(next) => {
        if (next !== undefined) onChange(next as Status);
      }}
      triggerProps={{
        autoAlignPopupWidth: false,
        className: 'ov-wiki-dashboard__severity-popover',
      }}
      dropdownMenuClassName="ov-wiki-dashboard__severity-menu"
      aria-label={`${t.conflictStatusFilter}: ${label(value)}`}
      className="ov-wiki-dashboard__severity-filter ov-wiki-dashboard__status-filter"
      renderFormat={() => (
        <>
          <span>{t.conflictStatusFilter}</span>
          <span className="ov-wiki-dashboard__filter-value">
            {label(value)}
          </span>
        </>
      )}
    >
      {values.map((status) => (
        <Select.Option key={status} value={status}>
          {label(status)}
        </Select.Option>
      ))}
    </Select>
  );
}
