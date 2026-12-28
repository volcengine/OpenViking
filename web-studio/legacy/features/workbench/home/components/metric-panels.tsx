import { Coins, Database, Search } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
import { useEffect, useRef } from 'react'

import { ErrorMessage } from '#legacy/shared/components/error-message'
import { Skeleton } from '#legacy/shared/ui/skeleton'

import {
  DetailRow,
  Panel,
} from '#legacy/features/workbench/home/components/panel'
import {
  asNumber,
  formatNumber,
} from '#legacy/features/workbench/home/lib/format'
import type {
  ContextCounts,
  HomeT,
  RetrievalCounts,
  TokenCounts,
} from '#legacy/features/workbench/home/types/dashboard'

function parseDisplayNumber(value: string): number | null {
  const normalized = value.replace(/,/g, '').trim()
  if (!normalized) return null
  const numeric = Number(normalized)
  return Number.isFinite(numeric) ? numeric : null
}

function easeOutCubic(value: number): number {
  return 1 - Math.pow(1 - value, 3)
}

function MetricPanel({
  children,
  description,
  error,
  icon: Icon,
  isLoading,
  title,
  value,
}: {
  children?: ReactNode
  description: string
  error: Error | null
  icon: ComponentType<{ className?: string }>
  isLoading?: boolean
  title: string
  value: string
}) {
  const valueRef = useRef<HTMLSpanElement>(null)
  const previousValueRef = useRef<string | null>(null)

  useEffect(() => {
    if (isLoading || error) return
    const el = valueRef.current
    if (!el) return

    const target = parseDisplayNumber(value)
    if (
      target === null ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      el.textContent = value
      previousValueRef.current = value
      return
    }

    if (previousValueRef.current === value) {
      el.textContent = value
      return
    }

    const current =
      previousValueRef.current === null
        ? 0
        : (parseDisplayNumber(previousValueRef.current) ?? target)
    previousValueRef.current = value

    const startedAt = performance.now()
    const duration = 700
    let frame = 0

    const tick = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / duration)
      const next = current + (target - current) * easeOutCubic(progress)
      el.textContent = formatNumber(Math.round(next))
      if (progress < 1) {
        frame = requestAnimationFrame(tick)
      } else {
        el.textContent = value
      }
    }

    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [error, isLoading, value])

  return (
    <Panel className="flex min-h-[168px] flex-col p-4 sm:p-5">
      <div>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold tracking-normal text-muted-foreground">
              {title}
            </h2>
            <p className="sr-only">{description}</p>
          </div>
          <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground">
            <Icon className="size-4" />
          </span>
        </div>

        {isLoading ? (
          <Skeleton className="mt-4 h-10 w-24" />
        ) : error ? (
          <ErrorMessage
            error={error.message.trim() ? error : value}
            className="mt-4"
          />
        ) : (
          <div className="mt-4 wrap-anywhere text-4xl font-bold leading-none tracking-normal tabular-nums text-foreground">
            <span ref={valueRef}>{value}</span>
          </div>
        )}
      </div>

      {children && !isLoading && !error ? (
        <div className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-x-5 gap-y-1">
          {children}
        </div>
      ) : null}
    </Panel>
  )
}

export function ContextDataPanel({
  data,
  disabled,
  disabledMessage,
  error,
  isLoading,
  t,
}: {
  data: ContextCounts | undefined
  disabled: boolean
  disabledMessage: string
  error: Error | null
  isLoading: boolean
  t: HomeT
}) {
  const total = asNumber(data?.total)
  return (
    <MetricPanel
      description={t('contextData.description')}
      error={error}
      icon={Database}
      isLoading={isLoading}
      title={t('contextData.title')}
      value={error ? t('requestFailed') : disabled ? '—' : formatNumber(total)}
    >
      {disabled ? (
        <p className="text-xs text-muted-foreground">{disabledMessage}</p>
      ) : (
        <>
          <DetailRow
            label={t('contextData.files')}
            value={formatNumber(data?.files)}
          />
          <DetailRow
            label={t('contextData.skills')}
            value={formatNumber(data?.skills)}
          />
          <DetailRow
            label={t('contextData.memories')}
            value={formatNumber(data?.memories)}
          />
        </>
      )}
    </MetricPanel>
  )
}

export function TodayTokensPanel({
  data,
  disabled,
  disabledMessage,
  error,
  isLoading,
  t,
}: {
  data: TokenCounts | undefined
  disabled: boolean
  disabledMessage: string
  error: Error | null
  isLoading: boolean
  t: HomeT
}) {
  const total = asNumber(data?.total)
  return (
    <MetricPanel
      description={t('todayTokens.description')}
      error={error}
      icon={Coins}
      isLoading={isLoading}
      title={t('todayTokens.title')}
      value={error ? t('requestFailed') : disabled ? '—' : formatNumber(total)}
    >
      {disabled ? (
        <p className="text-xs text-muted-foreground">{disabledMessage}</p>
      ) : (
        <>
          <DetailRow
            label={t('todayTokens.vlmInput')}
            value={formatNumber(data?.vlm_input)}
          />
          <DetailRow
            label={t('todayTokens.vlmOutput')}
            value={formatNumber(data?.vlm_output)}
          />
          <DetailRow
            label={t('todayTokens.embeddingInput')}
            value={formatNumber(data?.embedding_input)}
          />
        </>
      )}
    </MetricPanel>
  )
}

export function TodayRetrievalsPanel({
  data,
  disabled,
  disabledMessage,
  error,
  isLoading,
  t,
}: {
  data: RetrievalCounts | undefined
  disabled: boolean
  disabledMessage: string
  error: Error | null
  isLoading: boolean
  t: HomeT
}) {
  const total = asNumber(data?.total)
  return (
    <MetricPanel
      description={t('todayRetrievals.description')}
      error={error}
      icon={Search}
      isLoading={isLoading}
      title={t('todayRetrievals.title')}
      value={error ? t('requestFailed') : disabled ? '—' : formatNumber(total)}
    >
      {disabled ? (
        <p className="text-xs text-muted-foreground">{disabledMessage}</p>
      ) : (
        <>
          <DetailRow
            label={t('todayRetrievals.find')}
            value={formatNumber(data?.find)}
          />
          <DetailRow
            label={t('todayRetrievals.search')}
            value={formatNumber(data?.search)}
          />
        </>
      )}
    </MetricPanel>
  )
}
