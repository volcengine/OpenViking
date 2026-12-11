import { useTranslation } from 'react-i18next'

import type { LogRecord } from '#legacy/features/admin/gateway/lib/api'
import { EMPTY_VALUE, formatCost } from '#legacy/features/admin/gateway/lib/format'

/** The same estimate in a request row and its expanded details. */
export function RequestCost({
  record,
  details = false,
}: {
  record: LogRecord
  details?: boolean
}) {
  const { t, i18n } = useTranslation('gateway')
  if (record.estimated_cost === undefined) return null
  const cost = record.estimated_cost
  return (
    <div className="text-xs text-muted-foreground tabular-nums">
      <span
        title={!details && !cost ? t('requests.cost.unavailable') : undefined}
      >
        {t('requests.cost.estimate', {
          value: cost
            ? cost.totals
                .map(({ amount, currency }) =>
                  formatCost(amount, currency, i18n.resolvedLanguage),
                )
                .join(' · ')
            : EMPTY_VALUE,
        })}
      </span>
      {cost?.partial ? (
        <span title={details ? undefined : t('requests.cost.partialHint')}>
          {' '}
          · {t('requests.cost.partial')}
        </span>
      ) : null}
      {details && !cost ? (
        <p className="mt-1">{t('requests.cost.unavailable')}</p>
      ) : null}
      {details && cost?.partial ? (
        <p className="mt-1">{t('requests.cost.partialHint')}</p>
      ) : null}
      {details && cost?.includes_summary ? (
        <p className="mt-1">{t('requests.cost.includesSummary')}</p>
      ) : null}
    </div>
  )
}
