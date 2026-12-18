import { ExperienceDashboard } from '@openviking/react/modules/experience-dashboard'
import type { ExperienceDataSource } from '@openviking/react/modules/experience-dashboard'
import '@openviking/react/modules/experience-dashboard/style.css'
import { useQuery } from '@tanstack/react-query'
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { LazyFilePreview } from '#/features/workbench/resources/components/lazy-file-preview'
import { fetchFsStat } from '#/features/workbench/resources/lib/api'
import { fileNameFromUri } from '#/shared/lib/viking-uri'
import { Button } from '#/shared/ui/button'
import {
  fetchOutcomeDistribution,
  fetchSourceTrajectories,
  fetchTrajectories,
} from './lib/api'

// Keep Studio transport and link normalization. The dashboard owns request lifetimes.
const studioSource = {
  async outcomes({ uri, signal, startDate, endDate }) {
    return (
      await fetchOutcomeDistribution({
        experienceUri: uri,
        signal,
        timeRange: { startDate, endDate },
      })
    ).distribution
  },
  async trajectories({ uri, signal, startDate, endDate, offset, limit }) {
    const page = await fetchTrajectories({
      experienceUri: uri,
      signal,
      timeRange: { startDate, endDate },
      offset,
      limit,
    })
    return { ...page, nextOffset: offset + page.items.length }
  },
  async sources({ uri, signal }) {
    const sources = await fetchSourceTrajectories(uri, signal)
    return sources.map(({ uri: target, reason }) => ({
      uri: target,
      name: fileNameFromUri(target),
      description: reason,
    }))
  },
} satisfies ExperienceDataSource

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
        <ExperienceDashboard
          uri={experienceUri}
          kind="file"
          source={studioSource}
          defaultDays={0}
          onOpenUri={openResource}
        />
      </div>
    </div>
  )
}
