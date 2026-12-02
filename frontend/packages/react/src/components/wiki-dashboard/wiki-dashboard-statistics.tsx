import { WikiWarningIcon } from '../../icons/index.js';
import VersionIcon from '../../../../icons/svg/dashboards/current-version.svg?react';
import type { WikiDashboardLabels } from './types.js';

export function WikiDashboardStatistics({
  kind,
  count,
  currentVersion,
  limited,
  labels: t,
}: {
  kind: 'file' | 'directory';
  count?: number;
  currentVersion?: number | string;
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
      {currentVersion !== undefined ? (
        <div>
          <dt>{t.currentVersion}</dt>
          <dd>
            <VersionIcon
              aria-hidden="true"
              className="ov-wiki-dashboard__version-icon"
            />
            {typeof currentVersion === 'number' ? (
              `V${currentVersion}`
            ) : (
              <span title={currentVersion}>{currentVersion.slice(0, 8)}</span>
            )}
          </dd>
        </div>
      ) : null}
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
