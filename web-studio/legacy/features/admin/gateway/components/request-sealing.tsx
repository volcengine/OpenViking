import { LockKeyholeIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { ToneBadge } from '#legacy/features/admin/gateway/components/status-badges'
import type { LogRecord } from '#legacy/features/admin/gateway/lib/api'
import {
  formatDuration,
  formatNumber,
} from '#legacy/features/admin/gateway/lib/format'
import type { Translate } from '#legacy/features/admin/gateway/lib/localize'
import type { SealCounts } from '#legacy/features/admin/gateway/lib/sealing'
import {
  sealCounts,
  sealError,
  sealErrorStreamed,
  sealedAnything,
  sealingOn,
} from '#legacy/features/admin/gateway/lib/sealing'

/** Label, explanation and fix of a request sealing could not handle. */
export function sealFailure(t: Translate, record: LogRecord) {
  const code = sealError(record)
  if (!code) return undefined
  const key = `requests.sealing.failures.${code}` as const
  return {
    label: t(`${key}.label`),
    happened: t(
      sealErrorStreamed(record) ? `${key}.streamed` : `${key}.happened`,
    ),
    action: t(`${key}.action`),
  }
}

/** "3 texts sealed · 1 new value stored · 2 references unsealed". */
function sealSummary(t: Translate, counts: SealCounts, locale?: string) {
  return (['sealed', 'enrolled', 'unsealed'] as const)
    .filter((part) => counts[part] > 0)
    .map((part) =>
      t(`requests.sealing.${part}`, {
        count: counts[part],
        value: formatNumber(counts[part], locale),
      }),
    )
    .join(' · ')
}

/** True when the row shows a sealing badge: an error, or anything sealed. */
export function showsSealBadge(record: LogRecord): boolean {
  return Boolean(sealError(record)) || sealedAnything(sealCounts(record))
}

/**
 * Sealing in a request row: what failed, or how much was sealed. Nothing
 * when sealing was off or found nothing to seal.
 */
export function SealBadge({ record }: { record: LogRecord }) {
  const { t, i18n } = useTranslation('gateway')
  const locale = i18n.resolvedLanguage
  const failure = sealFailure(t, record)
  if (failure)
    return (
      <ToneBadge tone="danger" title={failure.happened}>
        <LockKeyholeIcon />
        {failure.label}
      </ToneBadge>
    )
  const counts = sealCounts(record)
  if (!sealedAnything(counts)) return null
  const [key, count] =
    counts.sealed > 0
      ? (['badgeSealed', counts.sealed] as const)
      : counts.unsealed > 0
        ? (['badgeUnsealed', counts.unsealed] as const)
        : (['badgeEnrolled', counts.enrolled] as const)
  return (
    <ToneBadge
      tone="neutral"
      title={sealSummary(t, counts, locale)}
      className="tabular-nums"
    >
      <LockKeyholeIcon />
      {t(`requests.sealing.${key}`, { value: formatNumber(count, locale) })}
    </ToneBadge>
  )
}

/** Lines of the sealing detail: error, counts, and the technical figures. */
export function SealDetails({ record }: { record: LogRecord }) {
  const { t, i18n } = useTranslation('gateway')
  const locale = i18n.resolvedLanguage
  const failure = sealFailure(t, record)
  const counts = sealCounts(record)
  const technical = [
    record.seal_calls
      ? t('requests.sealing.calls', {
          count: record.seal_calls,
          value: formatNumber(record.seal_calls, locale),
        })
      : null,
    record.seal_cache_hits
      ? t('requests.sealing.cacheHits', {
          count: record.seal_cache_hits,
          value: formatNumber(record.seal_cache_hits, locale),
        })
      : null,
    record.seal_ms === undefined
      ? null
      : t('requests.sealing.time', {
          duration: formatDuration(record.seal_ms, locale),
        }),
  ].filter((part): part is string => Boolean(part))
  return (
    <>
      {failure ? (
        <span className="text-destructive">{failure.label}</span>
      ) : null}
      {sealedAnything(counts) ? (
        <span className="tabular-nums">{sealSummary(t, counts, locale)}</span>
      ) : sealingOn(record) && !failure ? (
        <span className="text-muted-foreground">
          {t('requests.sealing.nothing')}
        </span>
      ) : null}
      {technical.length ? (
        <span className="text-xs text-muted-foreground tabular-nums">
          {technical.join(' · ')}
        </span>
      ) : null}
    </>
  )
}
