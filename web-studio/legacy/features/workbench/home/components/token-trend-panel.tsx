import { lazy, Suspense } from 'react'

import { ErrorMessage } from '#legacy/shared/components/error-message'
import { Skeleton } from '#legacy/shared/ui/skeleton'

import {
  EmptyState,
  Panel,
  SectionHeading,
} from '#legacy/features/workbench/home/components/panel'
import { TOKEN_SERIES_DAYS } from '#legacy/features/workbench/home/constants/dashboard'
import {
  getLastDaysRange,
  isDisabledPayload,
} from '#legacy/features/workbench/home/lib/format'
import { normalizeTokenSeries } from '#legacy/features/workbench/home/lib/normalize'
import type {
  ConsoleSeries,
  HomeT,
  TokenSeriesItem,
} from '#legacy/features/workbench/home/types/dashboard'

const TokenTrendChart = lazy(() =>
  import('#legacy/features/workbench/home/components/token-trend-chart').then(
    (module) => ({
      default: module.TokenTrendChart,
    }),
  ),
)

export function TokenTrendPanel({
  data,
  disabled: disabledProp,
  disabledMessage,
  error,
  isLoading,
  t,
}: {
  data: ConsoleSeries<TokenSeriesItem> | undefined
  disabled?: boolean
  disabledMessage?: string
  error: Error | null
  isLoading: boolean
  t: HomeT
}) {
  const items = normalizeTokenSeries(data?.items)
  const disabled = Boolean(disabledProp) || isDisabledPayload(data)
  const rangeLabel =
    data?.start_date && data.end_date
      ? `${data.start_date} - ${data.end_date}`
      : `${getLastDaysRange(TOKEN_SERIES_DAYS).startDate} - ${getLastDaysRange(TOKEN_SERIES_DAYS).endDate}`

  return (
    <Panel>
      <SectionHeading
        action={
          <span className="pt-1 text-xs tabular-nums text-muted-foreground">
            {rangeLabel}
          </span>
        }
        description={t('tokenTrend.description')}
        title={t('tokenTrend.title')}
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
        <EmptyState>{t('tokenTrend.empty')}</EmptyState>
      ) : (
        <Suspense fallback={<Skeleton className="h-72 w-full" />}>
          <TokenTrendChart items={items} t={t} />
        </Suspense>
      )}
    </Panel>
  )
}
