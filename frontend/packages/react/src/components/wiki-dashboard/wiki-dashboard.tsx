import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useTrack } from '../../shared/analytics/use-track.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useRenderErrors, wikiLabels } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
import { useState } from 'react';
import { useI18nRevision } from '../../shared/locale-context.js';
import { DashboardState } from '../../shared/dashboard/dashboard-state.js';
import { WikiConflictCard } from './wiki-conflict-card.js';
import { WikiDirectoryFiles } from './wiki-directory-files.js';
import { WikiSeverityFilter } from './wiki-severity-filter.js';
import { WikiStatusFilter } from './wiki-status-filter.js';
import { WikiDashboardStatistics } from './wiki-dashboard-statistics.js';
import type { WikiDashboardProps, WikiConflict } from './types.js';

function WikiDashboardContent(props: WikiDashboardProps) {
  const {
    kind,
    data,
    onOpenFile,
    onOpenDashboard,
    onRepairFile,
    onEditConflict,
    getActions: defineActions,
    labels,
    loading,
    error,
    onRetry,
    slots,
    className,
    ...rest
  } = props;
  const track = useTrack();
  const exposure = useExposure(
    'wiki_dashboard_show',
    kind === 'file' ? data?.path : kind,
  );
  useI18nRevision();
  const t = wikiLabels(labels);
  const [severity, setSeverity] = useState<WikiConflict['severity'] | 'all'>(
    'all',
  );
  const [status, setStatus] = useState<WikiConflict['state'] | 'all'>('all');
  const conflicts =
    kind === 'file'
      ? (data?.conflicts.filter(
          (item) =>
            (severity === 'all' || item.severity === severity) &&
            (status === 'all' || item.state === status),
        ) ?? [])
      : [];
  const showConflictType =
    kind === 'file' && data?.conflicts.some((item) => item.conflictType);
  const count = data
    ? kind === 'file'
      ? data.conflicts.filter((item) => item.state === 'unfixed').length
      : data.conflictFileCount
    : undefined;
  return (
    <div
      ref={exposure}
      role="region"
      aria-label={t.title.trim() ? t.title : wikiLabels().title}
      {...rest}
      className={['ov-wiki-dashboard', className].filter(Boolean).join(' ')}
    >
      <div className="ov-wiki-dashboard__body">
        <WikiDashboardStatistics
          kind={kind}
          count={count}
          limited={kind === 'directory' && data?.limited}
          labels={t}
        />
        <div className="ov-wiki-dashboard__toolbar">
          <h2>{kind === 'directory' ? t.allConflictFiles : t.conflicts}</h2>
          {kind === 'file' ? (
            <div className="ov-wiki-dashboard__filters">
              <WikiSeverityFilter
                value={severity}
                onChange={(value) => {
                  track('wiki_dashboard_filter_change');
                  setSeverity(value);
                }}
                labels={t}
              />
              <WikiStatusFilter
                value={status}
                onChange={(value) => {
                  track('wiki_dashboard_filter_change');
                  setStatus(value);
                }}
                labels={t}
              />
            </div>
          ) : null}
        </div>
        {kind === 'file' && conflicts.length ? (
          <div
            className="ov-wiki-dashboard__conflicts"
            role="region"
            aria-label={t.conflicts}
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Allow keyboard scrolling inside the labeled overflow region.
            tabIndex={0}
          >
            {conflicts.map((conflict) => (
              <WikiConflictCard
                key={conflict.id}
                conflict={conflict}
                path={data?.path}
                labels={t}
                showConflictType={showConflictType}
                onEditConflict={onEditConflict}
                onOpenUri={
                  onOpenFile
                    ? () => {
                        track('wiki_dashboard_resource_open_click');
                        onOpenFile();
                      }
                    : undefined
                }
                actions={defineActions?.(conflict)}
                details={
                  conflict.state === 'unfixed' && slots?.conflictDetails ? (
                    <slots.conflictDetails conflict={conflict} />
                  ) : undefined
                }
              />
            ))}
          </div>
        ) : kind === 'directory' && data?.files.length ? (
          <WikiDirectoryFiles
            data={data}
            labels={t}
            onOpen={
              onOpenDashboard
                ? (file) => {
                    track('wiki_dashboard_dashboard_open_click');
                    onOpenDashboard?.(file);
                  }
                : undefined
            }
            defineActions={defineActions}
            onRepairFile={onRepairFile}
          />
        ) : (
          <DashboardState
            illustration="documents"
            state={{ loading, error, onRetry }}
            empty={t.empty}
            loading={t.loading}
            failed={t.failed}
            retry={t.retry}
          />
        )}
        {kind === 'directory' && data?.limited ? (
          <p className="ov-wiki-dashboard__limited">{t.limited}</p>
        ) : null}
      </div>
    </div>
  );
}

function WikiDashboardView(props: WikiDashboardProps) {
  return (
    <ErrorBoundary
      fallback={props.slots?.errorFallback}
      message={useRenderErrors().dashboard}
      resetKeys={[props.kind]}
    >
      <WikiDashboardContent {...props} />
    </ErrorBoundary>
  );
}

/**
 * 仅展示提供的数据。目录通过 data.files 列出文件，文件视图用 onOpenFile 打开原文。
 * Pass directory files or a single file view. The host owns navigation and repairs.
 *
 * @example
 * ```tsx
 * import { WikiDashboard } from '@openviking/react/components/wiki-dashboard'
 * import '@openviking/react/components/wiki-dashboard/style.css'
 *
 * function Demo() {
 *   return <WikiDashboard kind="directory" data={{ files: ['summary.md'] }} onOpenDashboard={uri => console.log(uri)} />
 * }
 * ```
 */
export const WikiDashboard = withMonitoring(WikiDashboardView, 'WikiDashboard');
