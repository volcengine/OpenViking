import { lazy, Suspense, useMemo } from 'react'

import { ErrorMessage } from '#legacy/shared/components/error-message'
import { Skeleton } from '#legacy/shared/ui/skeleton'

import {
  EmptyState,
  Panel,
  SectionHeading,
} from '#legacy/features/workbench/home/components/panel'
import { COMMIT_SERIES_DAYS } from '#legacy/features/workbench/home/constants/dashboard'
import {
  formatNumber,
  getLastDaysRange,
  isDisabledPayload,
  parseDateKey,
} from '#legacy/features/workbench/home/lib/format'
import {
  buildHeatmapPanelColors,
  computeCommitHeatmapStats,
  normalizeCommitHeatmapData,
} from '#legacy/features/workbench/home/lib/normalize'
import type {
  ConsoleSeries,
  ContextCommitItem,
  HomeT,
} from '#legacy/features/workbench/home/types/dashboard'

const ContextCommitsHeatmap = lazy(() =>
  import('#legacy/features/workbench/home/components/context-commits-heatmap').then(
    (module) => ({
      default: module.ContextCommitsHeatmap,
    }),
  ),
)

export function ContextCommitsPanel({
  data,
  disabled: disabledProp,
  disabledMessage,
  error,
  isLoading,
  t,
}: {
  data: ConsoleSeries<ContextCommitItem> | undefined
  disabled?: boolean
  disabledMessage?: string
  error: Error | null
  isLoading: boolean
  t: HomeT
}) {
  const items = useMemo(
    () => normalizeCommitHeatmapData(data?.items),
    [data?.items],
  )
  const panelColors = useMemo(() => buildHeatmapPanelColors(items), [items])
  const totalCommits = useMemo(
    () => items.reduce((total, item) => total + item.count, 0),
    [items],
  )
  const stats = useMemo(() => computeCommitHeatmapStats(items), [items])
  const disabled = Boolean(disabledProp) || isDisabledPayload(data)
  const rangeLabel =
    data?.start_date && data.end_date
      ? `${data.start_date} - ${data.end_date}`
      : `${getLastDaysRange(COMMIT_SERIES_DAYS).startDate} - ${getLastDaysRange(COMMIT_SERIES_DAYS).endDate}`
  const range = getLastDaysRange(COMMIT_SERIES_DAYS)
  const startDate = parseDateKey(data?.start_date ?? range.startDate)
  const endDate = parseDateKey(data?.end_date ?? range.endDate)
  const title =
    !isLoading && !error && !disabled
      ? totalCommits > 0
        ? t('contextCommits.yearlyTotal', { count: formatNumber(totalCommits) })
        : t('contextCommits.yearlyEmpty')
      : t('contextCommits.title')

  return (
    <Panel>
      <SectionHeading
        action={
          <span className="pt-1 text-xs tabular-nums text-muted-foreground">
            {rangeLabel}
          </span>
        }
        description={t('contextCommits.description')}
        title={title}
      />

      {isLoading ? (
        <Skeleton className="h-72 w-full" />
      ) : error ? (
        <EmptyState>
          <ErrorMessage
            error={error.message.trim() ? error : t('requestFailed')}
            className="min-w-0"
          />
        </EmptyState>
      ) : disabled ? (
        <EmptyState>{disabledMessage ?? t('usageDisabled')}</EmptyState>
      ) : items.length === 0 ? (
        <EmptyState>{t('contextCommits.empty')}</EmptyState>
      ) : (
        <Suspense fallback={<Skeleton className="h-72 w-full" />}>
          <ContextCommitsHeatmap
            endDate={endDate}
            items={items}
            panelColors={panelColors}
            startDate={startDate}
            stats={stats}
            t={t}
          />
        </Suspense>
      )}
    </Panel>
  )
}
