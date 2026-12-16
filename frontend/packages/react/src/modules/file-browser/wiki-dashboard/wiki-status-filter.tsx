import {
  Select,
  SelectOption,
} from '../../../shared/primitives/select/index.js';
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
    <Select<Status>
      value={[value]}
      variant="simple"
      size="small"
      onChange={([next]) => {
        if (next !== undefined) onChange(next);
      }}
      popupClassName="ov-wiki-dashboard__severity-popover"
      listboxClassName="ov-wiki-dashboard__severity-menu"
      aria-label={`${t.conflictStatusFilter}: ${label(value)}`}
      className="ov-wiki-dashboard__severity-filter ov-wiki-dashboard__status-filter"
      renderValue={() => (
        <>
          <span>{t.conflictStatusFilter}</span>
          <span className="ov-wiki-dashboard__filter-value">
            {label(value)}
          </span>
        </>
      )}
    >
      {values.map((status) => (
        <SelectOption key={status} value={status}>
          {label(status)}
        </SelectOption>
      ))}
    </Select>
  );
}
