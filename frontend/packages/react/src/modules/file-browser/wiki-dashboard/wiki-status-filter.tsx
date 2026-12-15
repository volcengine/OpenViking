import { Select } from '@arco-design/web-react';
import ChevronIcon from '../../../../../icons/svg/dashboards/filter-chevron.svg?react';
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
      onChange={onChange}
      arrowIcon={<ChevronIcon aria-hidden="true" />}
      triggerProps={{
        className: 'ov-wiki-dashboard__severity-popover',
        position: 'bottom',
        autoAlignPopupWidth: false,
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
