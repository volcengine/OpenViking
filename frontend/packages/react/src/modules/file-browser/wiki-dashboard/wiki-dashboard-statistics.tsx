import { WikiWarningIcon } from '../../../icons/index.js';
import type { WikiDashboardLabels } from './types.js';

export function WikiDashboardStatistics({
  kind,
  count,
  limited,
  labels: t,
}: {
  kind: 'file' | 'directory';
  count?: number;
  limited?: boolean;
  labels: Required<WikiDashboardLabels>;
}) {
  const file = kind === 'file';
  const countLabel =
    count === undefined
      ? '—'
      : !file && count >= 100
        ? '99+'
        : `${count}${limited ? '+' : ''}`;
  return (
    <dl className="ov-wiki-dashboard__statistics">
      <div>
        <dt>{file ? t.pending : t.conflictFiles}</dt>
        <dd
          className={
            file && count ? 'ov-wiki-dashboard__pending-count' : undefined
          }
        >
          <WikiWarningIcon aria-hidden="true" width={14} height={14} />
          {countLabel}
        </dd>
      </div>
    </dl>
  );
}
