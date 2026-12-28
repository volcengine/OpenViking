import { useQuery } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { ChevronRightIcon, FileTextIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { Button } from '#/shared/ui/button'
import { Input } from '#/shared/ui/input'
import { ExperienceSetupGuide } from './components/experience-setup-guide'
import { fetchExperiences, searchExperiences } from './lib/api'
import { buildExperiencesUri } from './lib/experience'

const PAGE_SIZE = 20

export function AgentExperienceRoute() {
  const { connection, identityScopeKey } = useAppConnection()
  const navigate = useNavigate()
  const uri = buildExperiencesUri(connection.userId)

  return (
    <AgentExperienceList
      key={identityScopeKey}
      directoryUri={uri}
      onOpenFile={(experienceUri) => {
        void navigate({
          to: '/agent-experience/$experienceUri',
          params: { experienceUri },
        })
      }}
      standalone
    />
  )
}

export function AgentExperienceList({
  directoryUri,
  onOpenFile,
  standalone = false,
}: {
  directoryUri: string
  onOpenFile: (uri: string) => void
  standalone?: boolean
}) {
  const { t } = useTranslation('agentExperiencePage')
  const { identityScopeKey } = useAppConnection()
  const [keyword, setKeyword] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSearch(keyword.trim())
      setPage(0)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [keyword])

  const query = useQuery({
    queryKey: [
      'agent-experience-list',
      identityScopeKey,
      directoryUri,
      search,
      page,
    ],
    queryFn: ({ signal }) =>
      search
        ? searchExperiences({
            experiencesUri: directoryUri,
            keyword: search,
            signal,
          })
        : fetchExperiences({
            experiencesUri: directoryUri,
            page,
            pageSize: PAGE_SIZE,
            signal,
          }),
    staleTime: 30_000,
  })

  const items = query.data?.items ?? []
  const hasMore = Boolean(query.data?.hasMore)
  const showPagination = page > 0 || hasMore

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {standalone ? (
        <>
          <h1 className="text-2xl font-semibold tracking-tight">
            {t('title')}
          </h1>
          <ExperienceSetupGuide />
        </>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Input
          aria-label={t('searchPlaceholder')}
          className="max-w-sm"
          placeholder={t('searchPlaceholder')}
          type="search"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
        />
        <Button
          variant="outline"
          size="sm"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          {t('refresh')}
        </Button>
      </div>
      <div className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4">
        {query.isPending ? (
          <p
            role="status"
            className="py-6 text-center text-sm text-muted-foreground"
          >
            {t('detail.loading')}
          </p>
        ) : query.isError ? (
          <div
            role="alert"
            className="flex flex-col items-center gap-2 py-6 text-sm text-destructive"
          >
            <span>{query.error.message || t('detail.loadFailed')}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void query.refetch()}
            >
              {t('detail.retry')}
            </Button>
          </div>
        ) : items.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {search ? t('searchNoResults') : t('detail.emptyList')}
          </p>
        ) : (
          <div className="flex flex-col divide-y">
            {items.map((item) => (
              <button
                key={item.uri}
                type="button"
                className="flex w-full items-center gap-3 py-2.5 text-left text-sm transition-colors hover:bg-muted/50"
                onClick={() => onOpenFile(item.uri)}
              >
                <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {item.name}
                </span>
                {item.modTime ? (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {item.modTime}
                  </span>
                ) : null}
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
              </button>
            ))}
          </div>
        )}
        {showPagination ? (
          <div className="flex items-center justify-end gap-2 border-t pt-3">
            <Button
              variant="outline"
              size="sm"
              disabled={page === 0}
              onClick={() => setPage((current) => Math.max(0, current - 1))}
            >
              {t('detail.previousPage')}
            </Button>
            <span className="text-xs text-muted-foreground">
              {t('detail.pageLabel', { page: page + 1 })}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={!hasMore || query.isFetching}
              onClick={() => setPage((current) => current + 1)}
            >
              {t('detail.nextPage')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
