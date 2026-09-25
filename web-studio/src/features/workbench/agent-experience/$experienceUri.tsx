import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { ChevronRightIcon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { LazyFilePreview } from '#/features/workbench/resources/components/lazy-file-preview'
import { fetchFsStat } from '#/features/workbench/resources/lib/api'
import { fileNameFromUri } from '#/shared/lib/viking-uri'
import { Button } from '#/shared/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '#/shared/ui/tabs'
import {
  fetchExperienceUsage,
  fetchOutcomeDistribution,
  fetchSourceTrajectories,
  fetchTrajectories,
} from './lib/api'
import { resolveTimeRange } from './lib/experience'

const PAGE_LIMIT = 20
const DAY_OPTIONS = [0, 7, 30] as const

const routeApi = getRouteApi('/agent-experience/$experienceUri')

export function ExperienceDetailRoute() {
  const { experienceUri } = routeApi.useParams()
  const { identityScopeKey } = useAppConnection()
  return (
    <ExperienceDetail
      key={`${identityScopeKey}:${experienceUri}`}
      experienceUri={experienceUri}
    />
  )
}

function ExperienceDetail({ experienceUri }: { experienceUri: string }) {
  const { t } = useTranslation('agentExperiencePage')
  const { identityScopeKey } = useAppConnection()
  const navigate = useNavigate()
  const [tab, setTab] = useState<'impact' | 'source'>('impact')
  const [days, setDays] = useState<(typeof DAY_OPTIONS)[number]>(0)
  const timeRange = resolveTimeRange(days)

  const openResource = (uri: string) => {
    void navigate({
      to: '/filesystem',
      search: uri.endsWith('/') ? { uri } : { file: uri },
    })
  }

  const file = useQuery({
    queryKey: ['agent-experience-file', identityScopeKey, experienceUri],
    queryFn: () => fetchFsStat(experienceUri, { throwOnError: true }),
  })

  const outcomes = useQuery({
    enabled: tab === 'impact',
    queryKey: [
      'agent-experience-outcomes',
      identityScopeKey,
      experienceUri,
      timeRange,
    ],
    queryFn: ({ signal }) =>
      fetchOutcomeDistribution({ experienceUri, timeRange, signal }),
    retry: false,
  })
  const usage = useQuery({
    enabled: tab === 'impact',
    queryKey: [
      'agent-experience-usage',
      identityScopeKey,
      experienceUri,
      timeRange,
    ],
    queryFn: ({ signal }) =>
      fetchExperienceUsage({ experienceUri, timeRange, signal }),
    retry: false,
  })

  const trajectories = useInfiniteQuery({
    enabled: tab === 'impact',
    queryKey: [
      'agent-experience-trajectories',
      identityScopeKey,
      experienceUri,
      timeRange,
    ],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      fetchTrajectories({
        experienceUri,
        offset: pageParam,
        limit: PAGE_LIMIT,
        timeRange,
        signal,
      }),
    getNextPageParam: (lastPage) =>
      lastPage.hasMore && lastPage.items.length > 0
        ? lastPage.offset + lastPage.items.length
        : undefined,
    retry: false,
  })

  const sources = useQuery({
    enabled: tab === 'source',
    queryKey: ['agent-experience-sources', identityScopeKey, experienceUri],
    queryFn: ({ signal }) => fetchSourceTrajectories(experienceUri, signal),
    retry: false,
  })

  const trajectoryItems =
    trajectories.data?.pages.flatMap((page) => page.items) ?? []
  const distribution = outcomes.data?.distribution ?? []
  const sourceItems = sources.data ?? []
  const totalOutcomes = distribution.reduce((sum, item) => sum + item.count, 0)
  const usageStats = usage.data?.available
    ? {
        recallCount: usage.data.recallCount,
        injectCount: usage.data.injectCount,
        injectionRate:
          usage.data.recallCount > 0
            ? Math.round((usage.data.injectCount / usage.data.recallCount) * 100)
            : 0,
      }
    : null

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <header className="flex flex-wrap items-center gap-3">
        <Button
          render={<Link to="/agent-experience" />}
          nativeButton={false}
          variant="ghost"
          size="sm"
        >
          {t('detail.back')}
        </Button>
        <h1 className="min-w-0 truncate text-xl font-semibold">
          {fileNameFromUri(experienceUri)}
        </h1>
      </header>
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
        <div className="flex h-[min(65vh,640px)] min-w-0 flex-col overflow-hidden rounded-lg border">
          {file.isError ? (
            <div className="grid gap-2 p-4" role="alert">
              {file.error.message}
              <Button
                variant="outline"
                size="sm"
                className="w-fit"
                onClick={() => void file.refetch()}
              >
                {t('refresh')}
              </Button>
            </div>
          ) : file.data ? (
            <LazyFilePreview
              file={file.data}
              readOnly
              showCloseButton={false}
              onClose={() => {}}
              onNavigate={openResource}
            />
          ) : (
            <p role="status" className="p-4">
              {t('detail.contentLoading')}
            </p>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-4 rounded-lg border bg-card p-4">
          <Tabs
            value={tab}
            onValueChange={(next) =>
              setTab(next === 'source' ? 'source' : 'impact')
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <TabsList>
                <TabsTrigger value="impact">
                  {t('detail.impactTab')}
                </TabsTrigger>
                <TabsTrigger value="source">
                  {t('detail.sourcesTab')}
                </TabsTrigger>
              </TabsList>
              {tab === 'impact' ? (
                <div className="flex items-center gap-1">
                  {DAY_OPTIONS.map((option) => (
                    <Button
                      key={option}
                      size="sm"
                      variant={days === option ? 'secondary' : 'ghost'}
                      onClick={() => setDays(option)}
                    >
                      {option === 0
                        ? t('detail.allTime')
                        : option === 7
                          ? t('detail.last7Days')
                          : t('detail.last30Days')}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>

            <TabsContent value="impact" className="mt-4 flex flex-col gap-5">
              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-medium">
                  {t('detail.usageTitle')}
                </h2>
                {usage.isPending ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {t('detail.loading')}
                  </p>
                ) : usage.isError ? (
                  <div
                    role="alert"
                    className="flex items-center gap-2 text-xs text-destructive"
                  >
                    <span>
                      {usage.error.message || t('detail.loadFailed')}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void usage.refetch()}
                    >
                      {t('detail.retry')}
                    </Button>
                  </div>
                ) : !usageStats ? (
                  <p className="text-xs text-muted-foreground">
                    {t('detail.empty')}
                  </p>
                ) : (
                  <div className="grid grid-cols-3 gap-2">
                    <div className="rounded-md border p-2.5">
                      <div className="text-xs text-muted-foreground">
                        {t('detail.recallCount')}
                      </div>
                      <div className="mt-1 text-base font-semibold tabular-nums">
                        {usageStats.recallCount}
                      </div>
                    </div>
                    <div className="rounded-md border p-2.5">
                      <div className="text-xs text-muted-foreground">
                        {t('detail.injectCount')}
                      </div>
                      <div className="mt-1 text-base font-semibold tabular-nums">
                        {usageStats.injectCount}
                      </div>
                    </div>
                    <div className="rounded-md border p-2.5">
                      <div className="text-xs text-muted-foreground">
                        {t('detail.injectionRate')}
                      </div>
                      <div className="mt-1 text-base font-semibold tabular-nums">
                        {usageStats.injectionRate}%
                      </div>
                    </div>
                  </div>
                )}
              </section>

              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-medium">
                  {t('detail.outcomesTitle')}
                </h2>
                {outcomes.isPending ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {t('detail.loading')}
                  </p>
                ) : outcomes.isError ? (
                  <div
                    role="alert"
                    className="flex items-center gap-2 text-xs text-destructive"
                  >
                    <span>
                      {outcomes.error.message || t('detail.loadFailed')}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void outcomes.refetch()}
                    >
                      {t('detail.retry')}
                    </Button>
                  </div>
                ) : distribution.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t('detail.empty')}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {distribution.map((item) => {
                      const ratio =
                        totalOutcomes > 0
                          ? Math.round((item.count / totalOutcomes) * 100)
                          : 0
                      return (
                        <div
                          key={item.outcome}
                          className="flex items-center gap-3 text-xs"
                        >
                          <span className="w-20 shrink-0 text-muted-foreground">
                            {t(`detail.outcomes.${item.outcome}`)}
                          </span>
                          <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                            <div
                              className="h-full rounded-full bg-primary"
                              style={{ width: `${ratio}%` }}
                            />
                          </div>
                          <span className="w-10 shrink-0 text-right tabular-nums">
                            {item.count}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              <section className="flex flex-col gap-2">
                <h2 className="text-sm font-medium">
                  {t('detail.trajectoriesTitle')}
                </h2>
                {trajectories.isPending ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    {t('detail.loading')}
                  </p>
                ) : trajectories.isError && trajectoryItems.length === 0 ? (
                  <div
                    role="alert"
                    className="flex items-center gap-2 text-xs text-destructive"
                  >
                    <span>
                      {trajectories.error.message || t('detail.loadFailed')}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void trajectories.refetch()}
                    >
                      {t('detail.retry')}
                    </Button>
                  </div>
                ) : trajectoryItems.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {t('detail.empty')}
                  </p>
                ) : (
                  <div className="flex flex-col divide-y">
                    {trajectoryItems.map((item) => (
                      <button
                        key={item.uri}
                        type="button"
                        className="flex w-full items-center gap-2 py-2 text-left text-sm hover:bg-muted/50"
                        onClick={() => openResource(item.uri)}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">
                            {item.name}
                          </div>
                          {item.description ? (
                            <div className="truncate text-xs text-muted-foreground">
                              {item.description}
                            </div>
                          ) : null}
                        </div>
                        <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                      </button>
                    ))}
                  </div>
                )}
                {trajectories.isFetchNextPageError ? (
                  <div
                    role="alert"
                    className="flex items-center justify-between gap-2 pt-2 text-xs text-destructive"
                  >
                    <span>
                      {trajectories.error.message || t('detail.loadFailed')}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => void trajectories.fetchNextPage()}
                    >
                      {t('detail.retry')}
                    </Button>
                  </div>
                ) : trajectories.hasNextPage ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={trajectories.isFetchingNextPage}
                    onClick={() => void trajectories.fetchNextPage()}
                  >
                    {t('detail.loadMore')}
                  </Button>
                ) : null}
              </section>
            </TabsContent>

            <TabsContent value="source" className="mt-4 flex flex-col gap-2">
              {sources.isPending ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {t('detail.loading')}
                </p>
              ) : sources.isError ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 text-xs text-destructive"
                >
                  <span>{sources.error.message || t('detail.loadFailed')}</span>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void sources.refetch()}
                  >
                    {t('detail.retry')}
                  </Button>
                </div>
              ) : sourceItems.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  {t('detail.empty')}
                </p>
              ) : (
                <div className="flex flex-col divide-y">
                  {sourceItems.map((item) => (
                    <button
                      key={item.uri}
                      type="button"
                      className="flex w-full items-center gap-2 py-2 text-left text-sm hover:bg-muted/50"
                      onClick={() => openResource(item.uri)}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">
                          {fileNameFromUri(item.uri)}
                        </div>
                        {item.reason ? (
                          <div className="truncate text-xs text-muted-foreground">
                            {item.reason}
                          </div>
                        ) : null}
                      </div>
                      <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
                    </button>
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  )
}
