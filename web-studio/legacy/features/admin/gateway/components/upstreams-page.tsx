import {
  useMutation,
  useMutationState,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  EllipsisIcon,
  GripVerticalIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '#legacy/shared/lib/utils'
import { Badge } from '#legacy/shared/ui/badge'
import { Button } from '#legacy/shared/ui/button'
import { Card, CardContent } from '#legacy/shared/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '#legacy/shared/ui/dropdown-menu'
import { Switch } from '#legacy/shared/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '#legacy/shared/ui/table'

import { DocsLink } from '#legacy/features/admin/gateway/components/docs-link'
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from '#legacy/features/admin/gateway/components/empty-state'
import { Notice } from '#legacy/features/admin/gateway/components/notice'
import { ProviderName } from '#legacy/features/admin/gateway/components/provider-picker'
import { SectionHeader } from '#legacy/features/admin/gateway/components/section-header'
import {
  EmptyValue,
  ProtocolBadge,
  ToneBadge,
} from '#legacy/features/admin/gateway/components/status-badges'
import {
  DeleteUpstreamDialog,
  UpstreamTest,
} from '#legacy/features/admin/gateway/components/upstreams-actions'
import type {
  Upstream,
  VlmImportResult,
} from '#legacy/features/admin/gateway/lib/api'
import {
  importVlm,
  keysUsing,
  saveUpstream,
  toGatewayError,
} from '#legacy/features/admin/gateway/lib/api'
import { toastGatewayError } from '#legacy/features/admin/gateway/lib/error-toast'
import { hostFromUrl } from '#legacy/features/admin/gateway/lib/format'
import {
  authModeLabel,
  gatewayErrorMessage,
  vendorLabel,
} from '#legacy/features/admin/gateway/lib/localize'
import { findPreset } from '#legacy/features/admin/gateway/lib/provider-catalog'
import { NEW_ID } from '#legacy/features/admin/gateway/lib/search'
import {
  mayShadow,
  reorderPriorities,
  routingOrder,
  toUpstreamInput,
} from '#legacy/features/admin/gateway/lib/upstream-schema'
import {
  gatewayQueryKey,
  useGateway,
  useKeys,
  useUpstreams,
} from '#legacy/features/admin/gateway/lib/use-gateway'

/** Models shown as chips before the rest collapse into "+N". */
const VISIBLE_MODELS = 3

/**
 * Columns left out below `md`, so a row keeps its name, switch and actions on
 * screen; the name cell then shows protocol and provider under the host.
 */
const DESKTOP_ONLY = 'hidden md:table-cell'

type ToggleVariables = { upstream: Upstream; enabled: boolean }

/**
 * Turns upstreams on or off by saving each in full. A row's switch updates at
 * once and only that row rolls back, with a toast, if the gateway refuses.
 * Returns `toggle` and the ids whose save is still running.
 */
function useToggleUpstream() {
  const { t } = useTranslation('gateway')
  const { connection, scope } = useGateway()
  const queryClient = useQueryClient()
  const queryKey = gatewayQueryKey(scope, 'upstreams')
  const mutationKey = [...queryKey, 'toggle']
  const setEnabled = (id: string, enabled: boolean) =>
    queryClient.setQueryData<Upstream[]>(queryKey, (list) =>
      list?.map((item) => (item.id === id ? { ...item, enabled } : item)),
    )
  const { mutate } = useMutation({
    mutationKey,
    mutationFn: ({ upstream, enabled }: ToggleVariables) =>
      saveUpstream(connection, upstream.id, {
        ...toUpstreamInput(upstream),
        enabled,
      }),
    onMutate: async ({ upstream, enabled }) => {
      await queryClient.cancelQueries({ queryKey })
      setEnabled(upstream.id, enabled)
    },
    onError: (error, { upstream }) => {
      // `upstream` is the row as it was before the switch was flipped.
      setEnabled(upstream.id, upstream.enabled)
      toastGatewayError(t, error)
    },
    // Refetch after the last running toggle only (this one still counts), so
    // the fresh list doesn't undo switches whose save hasn't finished.
    onSettled: () =>
      queryClient.isMutating({ mutationKey }) <= 1
        ? queryClient.invalidateQueries({ queryKey })
        : undefined,
  })
  const pending = useMutationState({
    filters: { mutationKey, status: 'pending' },
    select: (mutation) =>
      (mutation.state.variables as ToggleVariables).upstream.id,
  })
  return { toggle: mutate, pending: new Set(pending) }
}

/** Save changed priorities together, then reconcile even a partially saved move. */
function useReorderUpstreams() {
  const { t } = useTranslation('gateway')
  const { connection, scope } = useGateway()
  const queryClient = useQueryClient()
  const queryKey = gatewayQueryKey(scope, 'upstreams')
  return useMutation({
    mutationFn: async (changed: Upstream[]) => {
      const results = await Promise.allSettled(
        changed.map((upstream) =>
          saveUpstream(connection, upstream.id, {
            ...toUpstreamInput(upstream),
            priority: upstream.priority,
          }),
        ),
      )
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    },
    onMutate: async (changed) => {
      await queryClient.cancelQueries({ queryKey })
      const priorities = new Map(
        changed.map(({ id, priority }) => [id, priority]),
      )
      queryClient.setQueryData<Upstream[]>(queryKey, (list) =>
        list?.map((upstream) => ({
          ...upstream,
          priority: priorities.get(upstream.id) ?? upstream.priority,
        })),
      )
    },
    onError: (error) => toastGatewayError(t, error),
    // Wait for every PUT before refetching: a failed move may still save some rows.
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  })
}

/**
 * Imports OpenViking's model settings as upstreams. Keeps what the last run
 * saved until it is dismissed or the gateway scope changes.
 */
export function useVlmImport({
  onSuccess,
  onError,
}: {
  onSuccess?: (result: VlmImportResult) => void
  onError?: (error: unknown) => void
} = {}) {
  const { connection, invalidate, scope } = useGateway()
  const [result, setResult] = React.useState<VlmImportResult | null>(null)
  React.useEffect(() => setResult(null), [scope])
  const importer = useMutation({
    mutationFn: () => importVlm(connection),
    onSuccess: async (next) => {
      setResult(next)
      onSuccess?.(next)
      await invalidate('upstreams')
    },
    onError: (error) => {
      onError?.(error)
      // A stale /access offered the import; the refreshed one hides it.
      return toGatewayError(error).reason === 'vlm_import_forbidden'
        ? invalidate('access')
        : undefined
    },
  })
  return { importer, result, dismiss: () => setResult(null) }
}

/** Model providers the gateway forwards requests to. */
export function UpstreamsPage() {
  const { t } = useTranslation('gateway')
  const { access, readOnly } = useGateway()
  const {
    importer,
    result: importResult,
    dismiss: dismissImport,
  } = useVlmImport()
  const upstreams = useUpstreams()
  const keys = useKeys()
  const { toggle, pending: toggling } = useToggleUpstream()
  const reorder = useReorderUpstreams()
  const [deleting, setDeleting] = React.useState<Upstream | null>(null)
  const [drag, setDrag] = React.useState<{ from: number; to: number } | null>(
    null,
  )

  const rows = React.useMemo(
    () => routingOrder(upstreams.data ?? []),
    [upstreams.data],
  )
  const refreshing = upstreams.isFetching || keys.isFetching
  const orderingDisabled = readOnly || reorder.isPending
  const move = (from: number, to: number) => {
    if (orderingDisabled) return
    const changed = reorderPriorities(rows, from, to)
    if (changed.length) reorder.mutate(changed)
  }

  const addButton = !readOnly ? (
    <Button
      size="sm"
      nativeButton={false}
      render={
        <Link
          to="/admin/gateway/upstreams/$upstreamId"
          params={{ upstreamId: NEW_ID }}
        />
      }
    >
      <PlusIcon />
      {t('upstreams.add')}
    </Button>
  ) : null
  const importButton = (empty = false) =>
    access?.can_import_vlm ? (
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={importer.isPending}
        title={t('upstreams.import.hint')}
        onClick={() => importer.mutate()}
      >
        {t(
          importer.isPending
            ? 'upstreams.import.running'
            : empty
              ? 'upstreams.import.useSettings'
              : 'upstreams.import.action',
        )}
      </Button>
    ) : null

  let body: React.ReactNode
  if (upstreams.isPending) {
    body = <LoadingState />
  } else if (upstreams.isError) {
    body = (
      <ErrorState
        title={t('upstreams.loadFailed')}
        error={upstreams.error}
        retrying={upstreams.isFetching}
        onRetry={() => void upstreams.refetch()}
      />
    )
  } else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<ServerIcon />}
        title={t('upstreams.empty.title')}
        description={t(
          readOnly ? 'upstreams.readOnly.empty' : 'upstreams.empty.description',
        )}
        action={
          <div className="flex flex-wrap gap-2">
            {importButton(true)}
            {addButton}
          </div>
        }
      />
    )
  } else {
    body = (
      <Table>
        <TableHeader>
          <TableRow className="bg-muted/20 hover:bg-muted/20">
            <TableHead className="pl-4">
              {t('upstreams.columns.name')}
            </TableHead>
            <TableHead className={DESKTOP_ONLY}>
              {t('upstreams.columns.protocol')}
            </TableHead>
            <TableHead className={DESKTOP_ONLY}>
              {t('upstreams.columns.provider')}
            </TableHead>
            <TableHead className={DESKTOP_ONLY}>
              {t('upstreams.columns.models')}
            </TableHead>
            <TableHead className={DESKTOP_ONLY}>
              {t('upstreams.columns.credentials')}
            </TableHead>
            <TableHead className={DESKTOP_ONLY}>
              {t('upstreams.columns.usedBy')}
            </TableHead>
            <TableHead>{t('upstreams.columns.enabled')}</TableHead>
            <TableHead className="pr-4 text-right">
              {t('upstreams.columns.actions')}
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((upstream, index) => (
            <UpstreamRow
              key={upstream.id}
              upstream={upstream}
              readOnly={readOnly}
              usedBy={keysUsing(keys.data, { upstreamId: upstream.id })}
              // A reorder saves rows in full, so a switch flipped meanwhile could be undone.
              toggling={toggling.has(upstream.id) || reorder.isPending}
              shadowing={mayShadow(rows, index)}
              canMoveUp={!orderingDisabled && index > 0}
              canMoveDown={!orderingDisabled && index < rows.length - 1}
              onMoveUp={() => move(index, index - 1)}
              onMoveDown={() => move(index, index + 1)}
              dragHandle={
                !readOnly ? (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    disabled={rows.length < 2}
                    aria-disabled={orderingDisabled || rows.length < 2}
                    draggable={!orderingDisabled && rows.length > 1}
                    className="cursor-grab aria-disabled:cursor-default active:cursor-grabbing"
                    aria-label={t('upstreams.order.handle', {
                      name: upstream.name,
                    })}
                    title={t('upstreams.order.handle', { name: upstream.name })}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData('text/plain', upstream.id)
                      const row = event.currentTarget.closest('tr')!
                      const bounds = row.getBoundingClientRect()
                      event.dataTransfer.setDragImage(
                        row,
                        event.clientX - bounds.left,
                        event.clientY - bounds.top,
                      )
                      setDrag({ from: index, to: index })
                    }}
                    onDragEnd={() => setDrag(null)}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')
                        return
                      event.preventDefault()
                      move(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                    }}
                  >
                    <GripVerticalIcon />
                  </Button>
                ) : null
              }
              dropProps={
                !readOnly
                  ? {
                      onDragOver: (event) => {
                        if (!drag) return
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                        if (drag.to !== index) setDrag({ ...drag, to: index })
                      },
                      onDrop: (event) => {
                        if (!drag) return
                        event.preventDefault()
                        move(drag.from, index)
                        setDrag(null)
                      },
                      className:
                        drag?.to === index && drag.from !== index
                          ? drag.from > index
                            ? 'border-t-2 border-t-primary'
                            : 'border-b-2 border-b-primary'
                          : undefined,
                    }
                  : undefined
              }
              onToggle={(enabled) => toggle({ upstream, enabled })}
              onDelete={() => setDeleting(upstream)}
            />
          ))}
        </TableBody>
      </Table>
    )
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-5">
      <SectionHeader
        description={t('upstreams.description')}
        actions={
          <>
            <DocsLink section="upstreams" />
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing}
              onClick={() => {
                void upstreams.refetch()
                void keys.refetch()
              }}
            >
              <RefreshCwIcon
                className={refreshing ? 'animate-spin' : undefined}
              />
              {t('actions.refresh')}
            </Button>
            {importButton()}
            {addButton}
          </>
        }
      />
      <p className="text-sm text-muted-foreground">
        {t('upstreams.order.description')}
      </p>
      {importer.isError ? (
        <Notice
          tone="danger"
          action={
            toGatewayError(importer.error).reason === 'vlm_import_unavailable'
              ? addButton
              : undefined
          }
        >
          {gatewayErrorMessage(t, importer.error)}
        </Notice>
      ) : null}
      {importResult ? (
        <ImportResultNotice result={importResult} onDismiss={dismissImport} />
      ) : null}
      <Card className="gap-0 overflow-hidden py-0">
        <CardContent className="p-0">{body}</CardContent>
      </Card>
      <DeleteUpstreamDialog
        upstream={deleting}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      />
    </div>
  )
}

/** What an import of OpenViking's model settings saved, and what needs a look. */
export function ImportResultNotice({
  result,
  onDismiss,
}: {
  result: VlmImportResult
  onDismiss: () => void
}) {
  const { t } = useTranslation('gateway')
  const { imported, needs_confirmation: confirm, skipped } = result
  // Upstreams awaiting Coding Plan confirmation are saved too.
  const saved = imported.length + confirm.length
  return (
    <Notice
      tone={confirm.length || skipped.length ? 'warning' : 'info'}
      action={
        <div className="flex flex-wrap gap-2">
          {skipped.length ? (
            <DocsLink section="importModels">{t('docs.learnMore')}</DocsLink>
          ) : null}
          <Button type="button" size="sm" variant="outline" onClick={onDismiss}>
            {t('upstreams.import.dismiss')}
          </Button>
        </div>
      }
    >
      {saved ? (
        <p className="font-medium">
          {t('upstreams.import.summary', { count: saved })}
        </p>
      ) : skipped.length ? null : (
        <p className="font-medium">{t('upstreams.import.nothing')}</p>
      )}
      {confirm.length ? (
        <div>
          <p>{t('upstreams.import.needsConfirmation')}</p>
          <ul className="list-inside list-disc">
            {confirm.map((item) => (
              <li key={item.id}>
                {item.name}{' '}
                <Link
                  className="font-medium underline underline-offset-4"
                  to="/admin/gateway/upstreams/$upstreamId"
                  params={{ upstreamId: item.id }}
                >
                  {t('upstreams.import.confirm')}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {skipped.length ? (
        <div>
          <p>{t('upstreams.import.skipped', { count: skipped.length })}</p>
          <ul className="list-inside list-disc">
            {skipped.map((item) => (
              <li key={item.id}>
                {item.id}:{' '}
                {t(`upstreams.import.reasons.${item.reason}`, {
                  defaultValue: t('upstreams.import.reasons.unknown'),
                })}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {saved ? <p className="text-xs">{t('upstreams.import.repeat')}</p> : null}
    </Notice>
  )
}

type UpstreamRowProps = {
  upstream: Upstream
  readOnly: boolean
  /** Keys that use this upstream; undefined while keys are loading. */
  usedBy: number | undefined
  toggling: boolean
  shadowing: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  onMoveUp: () => void
  onMoveDown: () => void
  dragHandle: React.ReactNode
  dropProps?: React.ComponentProps<typeof TableRow>
  onToggle: (enabled: boolean) => void
  onDelete: () => void
}

function UpstreamRow({
  upstream,
  readOnly,
  usedBy,
  toggling,
  shadowing,
  canMoveUp,
  canMoveDown,
  onMoveUp,
  onMoveDown,
  dragHandle,
  dropProps,
  onToggle,
  onDelete,
}: UpstreamRowProps) {
  const { t } = useTranslation('gateway')
  const provider = findPreset(upstream)?.provider
  const editLink = (
    <Link
      to="/admin/gateway/upstreams/$upstreamId"
      params={{ upstreamId: upstream.id }}
    />
  )
  return (
    <TableRow {...dropProps}>
      <TableCell className="pl-4 whitespace-normal">
        <div className="flex items-center gap-2">
          {dragHandle}
          {/* Names wrap to two lines; the host shows in full unless very long. */}
          <div className="grid max-w-56 min-w-24 gap-0.5 md:min-w-40">
            <Link
              to="/admin/gateway/upstreams/$upstreamId"
              params={{ upstreamId: upstream.id }}
              className="line-clamp-2 font-medium break-words hover:underline"
              title={upstream.name}
            >
              {upstream.name}
            </Link>
            <span
              className="max-w-full truncate font-mono text-xs text-muted-foreground md:w-max"
              title={upstream.base_url}
            >
              {hostFromUrl(upstream.base_url)}
            </span>
            <span className="mt-0.5 flex flex-wrap items-center gap-2 md:hidden">
              <ProtocolBadge protocol={upstream.protocol} />
              {provider ? (
                <ProviderName provider={provider} className="text-xs" />
              ) : null}
            </span>
          </div>
        </div>
      </TableCell>
      <TableCell className={DESKTOP_ONLY}>
        <ProtocolBadge protocol={upstream.protocol} />
      </TableCell>
      <TableCell className={cn(DESKTOP_ONLY, 'text-sm')}>
        {provider ? (
          <ProviderName provider={provider} className="max-w-40" />
        ) : upstream.vendor === 'generic' ? (
          <EmptyValue />
        ) : (
          vendorLabel(t, upstream.vendor)
        )}
      </TableCell>
      <TableCell className={DESKTOP_ONLY}>
        <ModelsSummary upstream={upstream} shadowing={shadowing} />
      </TableCell>
      <TableCell className={DESKTOP_ONLY}>
        <CredentialsSummary upstream={upstream} />
      </TableCell>
      <TableCell className={cn(DESKTOP_ONLY, 'text-sm')}>
        {usedBy === undefined ? (
          <EmptyValue />
        ) : usedBy === 0 ? (
          <span className="text-muted-foreground">
            {t('upstreams.notUsed')}
          </span>
        ) : (
          t('upstreams.usedBy', { count: usedBy })
        )}
      </TableCell>
      <TableCell>
        <Switch
          size="sm"
          checked={upstream.enabled}
          disabled={readOnly || toggling}
          aria-label={t(
            upstream.enabled
              ? 'upstreams.toggle.disable'
              : 'upstreams.toggle.enable',
            { name: upstream.name },
          )}
          onCheckedChange={(checked) => onToggle(checked)}
        />
      </TableCell>
      <TableCell className="pr-4">
        <div className="flex items-center justify-end gap-1">
          <UpstreamTest upstream={upstream} />
          {!readOnly ? (
            <>
              <Button
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-xs"
                nativeButton={false}
                render={editLink}
              >
                <PencilIcon />
                <span className="max-md:sr-only">{t('actions.edit')}</span>
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t('actions.more')}
                      title={t('actions.more')}
                    />
                  }
                >
                  <EllipsisIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-auto min-w-48">
                  <DropdownMenuItem disabled={!canMoveUp} onClick={onMoveUp}>
                    <ArrowUpIcon />
                    {t('upstreams.order.moveUp')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={!canMoveDown}
                    onClick={onMoveDown}
                  >
                    <ArrowDownIcon />
                    {t('upstreams.order.moveDown')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    variant="destructive"
                    className="items-start"
                    onClick={onDelete}
                  >
                    <Trash2Icon className="mt-0.5" />
                    <span className="grid gap-0.5">
                      <span>{t('upstreams.delete.action')}</span>
                      {usedBy ? (
                        <span className="text-xs">
                          {t('upstreams.delete.blocked', { count: usedBy })}
                        </span>
                      ) : null}
                    </span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : null}
        </div>
      </TableCell>
    </TableRow>
  )
}

/** Up to three model chips, "+N" for the rest, or "Any model"; alias count after. */
function ModelsSummary({
  upstream,
  shadowing,
}: {
  upstream: Upstream
  shadowing: boolean
}) {
  const { t } = useTranslation('gateway')
  const { models, aliases } = upstream
  const shown = models.slice(0, VISIBLE_MODELS)
  const hidden = models.slice(VISIBLE_MODELS)
  const aliasNames = Object.keys(aliases)
  return (
    <div className="flex max-w-80 flex-wrap items-center gap-1">
      {models.length === 0 ? (
        <span className="text-xs text-muted-foreground">
          {t('upstreams.models.any')}
        </span>
      ) : (
        shown.map((model) => (
          <Badge
            key={model}
            variant="secondary"
            className="max-w-40 font-mono font-normal"
            title={model}
          >
            <span className="truncate">{model}</span>
          </Badge>
        ))
      )}
      {hidden.length ? (
        <Badge
          variant="outline"
          className="font-normal text-muted-foreground"
          title={hidden.join(', ')}
        >
          {t('upstreams.models.more', { count: hidden.length })}
        </Badge>
      ) : null}
      {aliasNames.length ? (
        <span
          className="text-xs text-muted-foreground"
          title={aliasNames
            .map((name) => `${name} → ${aliases[name]}`)
            .join('\n')}
        >
          {t('upstreams.models.aliases', { count: aliasNames.length })}
        </span>
      ) : null}
      {shadowing ? (
        <span className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
          <TriangleAlertIcon className="size-3 shrink-0" />
          {t('upstreams.models.shadow')}
        </span>
      ) : null}
    </div>
  )
}

/** Who provides the provider key, with warnings that block every request. */
function CredentialsSummary({ upstream }: { upstream: Upstream }) {
  const { t } = useTranslation('gateway')
  const keyMissing = upstream.auth_mode === 'managed' && !upstream.has_api_key
  const blocked = upstream.coding_plan && !upstream.allow_coding_plan
  return (
    <div className="flex flex-col items-start gap-1">
      {keyMissing ? (
        <ToneBadge
          tone="warning"
          title={t('upstreams.credentials.keyMissingHint')}
        >
          <TriangleAlertIcon />
          {t('upstreams.credentials.keyMissing')}
        </ToneBadge>
      ) : (
        <span className="text-sm">{authModeLabel(t, upstream.auth_mode)}</span>
      )}
      {blocked ? (
        <ToneBadge tone="danger" title={t('upstreams.credentials.blockedHint')}>
          <TriangleAlertIcon />
          {t('upstreams.credentials.blocked')}
        </ToneBadge>
      ) : null}
    </div>
  )
}
