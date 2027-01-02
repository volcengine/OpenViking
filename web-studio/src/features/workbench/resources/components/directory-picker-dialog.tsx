import { useInfiniteQuery } from '@tanstack/react-query'
import { ChevronRight, FolderIcon, FolderOpen } from 'lucide-react'
import type { ReactNode } from 'react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { normalizeDirUri, normalizeFsEntries } from '#/shared/lib/viking-fs'
import type { VikingFsEntry } from '#/shared/types/viking-fs'
import {
  getFsLs,
  getOvResult,
  isOvClientError,
} from '#/shared/api/ov-client/index'
import { Button } from '#/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '#/shared/ui/dialog'
import { ScrollArea } from '#/shared/ui/scroll-area'
import { Spinner } from '#/shared/ui/spinner'
import type { FSListResult } from '@ov-server/api/v1/fs'

function getErrorMessage(error: unknown): string {
  if (isOvClientError(error)) {
    return `${error.code}: ${error.message}`
  }
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

interface DirectoryPickerDialogProps {
  emptyAction?: ReactNode
  userResourceRoot?: string
  identityScopeKey?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  value: string
  onSelect: (uri: string) => void
}

function parseBreadcrumbs(uri: string): Array<{ label: string; uri: string }> {
  const crumbs: Array<{ label: string; uri: string }> = [
    { label: 'viking://', uri: 'viking://' },
  ]
  const body = uri.slice('viking://'.length).replace(/\/$/, '')
  if (!body) return crumbs

  const segments = body.split('/')
  for (let i = 0; i < segments.length; i++) {
    crumbs.push({
      label: segments[i],
      uri: `viking://${segments.slice(0, i + 1).join('/')}/`,
    })
  }
  return crumbs
}

export function DirectoryPickerDialog({
  emptyAction,
  identityScopeKey = 'default',
  userResourceRoot,
  open,
  onOpenChange,
  value,
  onSelect,
}: DirectoryPickerDialogProps) {
  const { t } = useTranslation('addResource')
  const [browseUri, setBrowseUri] = useState(value)

  useEffect(() => {
    if (open) {
      setBrowseUri(value)
    }
  }, [open, value])

  const normalizedUri = normalizeDirUri(browseUri)

  const dirQuery = useInfiniteQuery({
    queryKey: ['dir-picker', identityScopeKey, normalizedUri],
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const request = getFsLs({
        query: {
          uri: normalizedUri,
          show_all_hidden: false,
          include_abstract: false,
          sort_by: 'name',
          offset: pageParam,
        },
        signal,
      })
      const result = await getOvResult<FSListResult>(request)
      const envelope = (await request).data as
        | { has_more?: boolean }
        | undefined
      const entries = normalizeFsEntries(result, normalizedUri)
      // Name sorting lists directories first. After the first file, only files remain.
      return {
        directories: entries.filter((entry) => entry.isDir),
        nextOffset:
          envelope?.has_more === true && entries.at(-1)?.isDir
            ? pageParam + result.length
            : undefined,
      }
    },
    getNextPageParam: (page) => page.nextOffset,
    enabled: open,
  })
  const directories =
    dirQuery.data?.pages.flatMap((page) => page.directories) ?? []

  const loadFailed = dirQuery.isError && !dirQuery.isFetchNextPageError
  const breadcrumbs = parseBreadcrumbs(normalizedUri)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('dirPicker.title')}</DialogTitle>
        </DialogHeader>

        {userResourceRoot && (
          <div
            className="flex gap-2"
            role="group"
            aria-label={t('dirPicker.scope')}
          >
            <Button
              type="button"
              size="sm"
              variant={
                normalizedUri.startsWith(normalizeDirUri(userResourceRoot))
                  ? 'secondary'
                  : 'ghost'
              }
              aria-pressed={normalizedUri.startsWith(
                normalizeDirUri(userResourceRoot),
              )}
              onClick={() => setBrowseUri(userResourceRoot)}
            >
              {t('dirPicker.mine')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={
                normalizedUri.startsWith('viking://resources/')
                  ? 'secondary'
                  : 'ghost'
              }
              aria-pressed={normalizedUri.startsWith('viking://resources/')}
              onClick={() => setBrowseUri('viking://resources/')}
            >
              {t('dirPicker.shared')}
            </Button>
          </div>
        )}
        {/* Breadcrumb */}
        <div className="flex flex-wrap items-center gap-1 text-sm">
          {breadcrumbs.map((crumb, i) => (
            <span key={crumb.uri} className="flex items-center gap-1">
              {i > 0 && (
                <ChevronRight className="size-3 text-muted-foreground" />
              )}
              <button
                type="button"
                className={`rounded px-1 py-0.5 hover:bg-muted ${
                  i === breadcrumbs.length - 1
                    ? 'font-medium text-foreground'
                    : 'text-muted-foreground'
                }`}
                onClick={() => setBrowseUri(crumb.uri)}
              >
                {crumb.label}
              </button>
            </span>
          ))}
        </div>

        {/* Directory list */}
        <ScrollArea className="h-[300px] rounded-md border">
          {dirQuery.isLoading ? (
            <div className="flex items-center justify-center py-12">
              <Spinner className="size-5" />
            </div>
          ) : loadFailed ? (
            <div className="px-4 py-8 text-center text-sm text-destructive">
              {t('dirPicker.error')}: {getErrorMessage(dirQuery.error)}
            </div>
          ) : directories.length > 0 || dirQuery.hasNextPage ? (
            <div className="p-1">
              {directories.map((entry: VikingFsEntry) => {
                const name =
                  entry.uri.replace(/\/$/, '').split('/').pop() || entry.uri
                return (
                  <button
                    key={entry.uri}
                    type="button"
                    className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-muted"
                    onClick={() => setBrowseUri(normalizeDirUri(entry.uri))}
                  >
                    <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{name}</span>
                  </button>
                )
              })}
              {dirQuery.isFetchNextPageError && (
                <p role="alert" className="px-3 py-2 text-sm text-destructive">
                  {t('dirPicker.error')}: {getErrorMessage(dirQuery.error)}
                </p>
              )}
              {dirQuery.hasNextPage && (
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full"
                  disabled={dirQuery.isFetching}
                  onClick={() => void dirQuery.fetchNextPage()}
                >
                  {dirQuery.isFetchingNextPage && (
                    <Spinner className="size-4" />
                  )}
                  {t('dirPicker.loadMore')}
                </Button>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-muted-foreground">
              <FolderOpen className="size-8" />
              <p className="text-sm">{t('dirPicker.empty')}</p>
              {emptyAction}
            </div>
          )}
        </ScrollArea>

        {/* Selected path */}
        <p className="truncate text-xs text-muted-foreground">
          {t('dirPicker.selected')}{' '}
          <span className="font-mono">{normalizedUri}</span>
        </p>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('dirPicker.cancel')}
          </Button>
          <Button
            disabled={dirQuery.isLoading || loadFailed}
            onClick={() => {
              onSelect(normalizedUri)
              onOpenChange(false)
            }}
          >
            {t('dirPicker.select')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
