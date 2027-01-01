import { useTranslation } from 'react-i18next'

import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '#legacy/shared/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '#legacy/shared/ui/table'

import type { OverviewCost } from '#legacy/features/admin/gateway/lib/api'
import {
  EMPTY_VALUE,
  formatCost,
  formatDateTime,
  formatNumber,
  formatPercent,
} from '#legacy/features/admin/gateway/lib/format'

/** Configured-price estimates, keeping currencies and the reporting window explicit. */
export function OverviewCostCard({ cost }: { cost: OverviewCost }) {
  const { t, i18n } = useTranslation('gateway')
  const locale = i18n.resolvedLanguage
  const coverage =
    cost.usage_eligible > 0
      ? formatPercent(cost.usage_reported / cost.usage_eligible, locale)
      : EMPTY_VALUE

  return (
    <Card role="region" aria-label={t('overview.cost.title')}>
      <CardHeader>
        <CardTitle>{t('overview.cost.title')}</CardTitle>
        <CardDescription>
          {cost.scope === 'today'
            ? t('overview.cost.today')
            : t('overview.cost.recent', {
                count: cost.request_count,
                number: formatNumber(cost.request_count, locale),
              })}
          <span className="ml-2">
            {t('overview.cost.since', {
              time: formatDateTime(cost.since, locale),
            })}
          </span>
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-4">
        {cost.totals.length ? (
          <div className="flex flex-wrap gap-x-8 gap-y-2">
            {cost.totals.map(({ currency, amount }) => (
              <p key={currency} className="text-xl font-semibold tabular-nums">
                {t('overview.cost.amount', {
                  value: formatCost(amount, currency, locale),
                })}
              </p>
            ))}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">
            {t('overview.cost.unavailable')}
          </p>
        )}
        <p className="text-xs text-muted-foreground">
          {t('overview.cost.description')}
        </p>
        {cost.models.length ? (
          <Table aria-label={t('overview.cost.byModel')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('overview.cost.model')}</TableHead>
                <TableHead className="text-right">
                  {t('overview.cost.title')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {cost.models.map(({ model, currency, amount }) => (
                <TableRow key={JSON.stringify([model, currency])}>
                  <TableCell className="font-mono text-xs">{model}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {formatCost(amount, currency, locale)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : null}
        <div className="grid gap-1 text-xs text-muted-foreground">
          <p className="tabular-nums">
            {t('overview.cost.coverage', {
              reported: formatNumber(cost.usage_reported, locale),
              eligible: formatNumber(cost.usage_eligible, locale),
              percent: coverage,
            })}
          </p>
          {cost.usage_reported < cost.usage_eligible ? (
            <p>{t('overview.cost.missingUsage')}</p>
          ) : null}
        </div>
      </CardContent>
    </Card>
  )
}
