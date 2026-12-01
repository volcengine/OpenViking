import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useTrack } from '../../shared/analytics/use-track.js';
import { useExposure } from '../../shared/analytics/use-exposure.js';
import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';
/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- Labelled conflict region must support keyboard horizontal scrolling. */
import { useState } from 'react';
import { useLocale } from '../../shared/locale-context.js';
import { Button } from '../../shared/primitives/button/button.js';
import { DashboardState } from '../../shared/dashboard/dashboard-state.js';
import { wikiLabels } from './labels.js';
import { WikiConflictCard } from './wiki-conflict-card.js';
import { WikiActionButton } from './wiki-action-button.js';
import { WikiFileIcon } from './wiki-file-icon.js';
import { WikiSeverityFilter } from './wiki-severity-filter.js';
import { WikiDashboardStatistics } from './wiki-dashboard-statistics.js';
import type { WikiDashboardProps, WikiConflict } from './types.js';

const conflictFilters = ['all', 'pendingLabel'] as const;

function WikiDashboardContent(props: WikiDashboardProps) {
  const {
    kind,
    data,
    locale: localeProp,
    onOpenUri,
    onOpenDashboard,
    onEditConflict,
    defineActions,
    labels,
    loading,
    error,
    onRetry,
    className,
    ...rest
  } = props;
  const track = useTrack();
  const exposure = useExposure(
    'wiki_dashboard_show',
    kind === 'file' ? data?.path : kind,
  );
  const locale = useLocale(localeProp);
  const t = wikiLabels(locale, labels);
  const [severity, setSeverity] = useState<WikiConflict['severity'] | 'all'>(
    'all',
  );
  const [status, setStatus] = useState<(typeof conflictFilters)[number]>('all');
  const conflicts =
    kind === 'file'
      ? (data?.conflicts.filter(
          (item) =>
            (severity === 'all' || item.severity === severity) &&
            (status === 'all' || item.state === 'unfixed'),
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
      aria-label={t.title.trim() ? t.title : wikiLabels(locale).title}
      {...rest}
      className={['ov-wiki-dashboard', className].filter(Boolean).join(' ')}
    >
      <div className="ov-wiki-dashboard__body">
        <WikiDashboardStatistics
          kind={kind}
          count={count}
          currentVersion={kind === 'file' ? data?.currentVersion : undefined}
          limited={kind === 'directory' && data?.limited}
          labels={t}
        />
        <div className="ov-wiki-dashboard__toolbar">
          <h2>{t.conflicts}</h2>
          {kind === 'file' ? (
            <div className="ov-wiki-dashboard__filters">
              <div
                role="group"
                aria-label={t.conflictStatusFilter}
                className="ov-wiki-dashboard__status-filter"
              >
                {conflictFilters.map((filter) => (
                  <Button
                    key={filter}
                    type="text"
                    size="mini"
                    aria-pressed={status === filter}
                    onClick={() => {
                      track('wiki_dashboard_filter_change');
                      setStatus(filter);
                    }}
                  >
                    {t[filter]}
                  </Button>
                ))}
              </div>
              <WikiSeverityFilter
                value={severity}
                onChange={(value) => {
                  track('wiki_dashboard_filter_change');
                  setSeverity(value);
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
                  onOpenUri
                    ? () => {
                        track('wiki_dashboard_resource_open_click');
                        onOpenUri();
                      }
                    : undefined
                }
                actions={defineActions?.(conflict)}
              />
            ))}
          </div>
        ) : kind === 'directory' && data?.files.length ? (
          <ul className="ov-wiki-dashboard__files">
            {data.files.map((file) => {
              const actions = defineActions?.(file) ?? [];
              return (
                <li key={file}>
                  <WikiFileIcon name={file} />
                  <button
                    type="button"
                    className="ov-wiki-dashboard__link"
                    disabled={!onOpenDashboard && !onOpenUri}
                    onClick={() => {
                      track('wiki_dashboard_dashboard_open_click');
                      (onOpenDashboard ?? onOpenUri)?.(file);
                    }}
                  >
                    <span>{file.split('/').pop()}</span>
                    <span className="ov-wiki-dashboard__file-uri">{file}</span>
                  </button>
                  {actions.length > 0 ? (
                    <div className="ov-wiki-dashboard__actions">
                      {actions.map(({ key, ...action }) => (
                        <WikiActionButton key={key} {...action} />
                      ))}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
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
  const { slots, ...contentProps } = props;
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors(props.locale).dashboard}
      locale={props.locale}
      resetKeys={[props.kind]}
    >
      <WikiDashboardContent {...contentProps} />
    </ErrorBoundary>
  );
}

export const WikiDashboard = withMonitoring(WikiDashboardView, 'WikiDashboard');
