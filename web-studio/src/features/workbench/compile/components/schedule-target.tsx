import {
  DEFAULT_SCHEDULE_ZONE,
  formatScheduleTime,
} from '#/features/workbench/compile/components/schedule-timezone'
import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { ContextLink } from '#/features/workbench/compile/components/context-link'
import {
  defaultSchedule,
  ScheduleFields,
} from '#/features/workbench/compile/components/schedule-fields'
import {
  CompileError,
  CompileLoading,
} from '#/features/workbench/compile/components/shared'
import {
  fetchCompileConfig,
  updateCompileConfig,
} from '#/features/workbench/compile/lib/api'
import type {
  CompileConfigSummary,
  fetchCompileConfigs,
  UpdateSchedule,
} from '#/features/workbench/compile/lib/api'
import { Button } from '#/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '#/shared/ui/dialog'
import { Switch } from '#/shared/ui/switch'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { InfiniteData } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { LoaderCircleIcon, PencilIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

type ConfigPage = Awaited<ReturnType<typeof fetchCompileConfigs>>

export function CompileScheduleTarget({
  target,
}: {
  target: CompileConfigSummary
}) {
  const { t, i18n } = useTranslation('compile')
  const { identityScopeKey } = useAppConnection()
  const configId = target.compile_name ?? target.to
  const client = useQueryClient()
  const navigate = useNavigate()
  const switchId = useId()
  const [editing, setEditing] = useState(false)
  const pendingRead = useRef<AbortController | null>(null)
  useEffect(() => () => pendingRead.current?.abort(), [])
  const mutation = useMutation({
    mutationFn: async (schedule: UpdateSchedule | null) => {
      // Read fresh source/Skill settings so a list action cannot restore stale ones.
      const controller = new AbortController()
      pendingRead.current = controller
      const config = await fetchCompileConfig(configId, controller.signal)
      // The active connection may have changed while reading the configuration.
      controller.signal.throwIfAborted()
      return updateCompileConfig({
        ...(config.compile_name
          ? { compile_name: config.compile_name, args: config.args }
          : {}),
        to: config.compile_name ? config.to : target.to,
        from: config.from,
        skill: config.skill,
        instruction: config.instruction,
        auto_update: schedule !== null,
        update_schedule: schedule,
      })
    },
    onSuccess: async (config) => {
      const listKey = ['compile-configs', identityScopeKey]
      await client.cancelQueries({ queryKey: listKey })
      client.setQueryData<InfiniteData<ConfigPage>>(
        listKey,
        (data) =>
          data && {
            ...data,
            pages: data.pages.map((page) => ({
              ...page,
              targets: page.targets.map((item) =>
                (item.compile_name ?? item.to) === configId
                  ? { ...item, ...config }
                  : item,
              ),
            })),
          },
      )
      setEditing(false)
      toast.success(
        t(config.auto_update ? 'schedule.saved' : 'schedule.turnedOff'),
      )
      await Promise.all([
        client.invalidateQueries({ queryKey: listKey }),
        client.invalidateQueries({
          queryKey: ['compile-config', identityScopeKey, configId],
          refetchType: 'none',
        }),
      ])
    },
  })
  const openEditor = () => {
    mutation.reset()
    setEditing(true)
  }
  const schedule = target.update_schedule
  const timeZone = schedule?.timezone ?? DEFAULT_SCHEDULE_ZONE
  const time = schedule
    ? `${String(schedule.hour).padStart(2, '0')}:${String(schedule.minute).padStart(2, '0')}`
    : ''
  const nextRun = target.next_run_at ? new Date(target.next_run_at) : null
  const validNextRun =
    target.auto_update && nextRun && !Number.isNaN(nextRun.getTime())
  const lastRun =
    target.last_run_time == null ? null : new Date(target.last_run_time * 1000)
  const formatTime = (value: Date) =>
    formatScheduleTime(value, i18n.language, timeZone)

  return (
    <li
      className="space-y-4 border-b p-5 last:border-b-0"
      aria-busy={mutation.isPending}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="min-w-0 flex-1 break-words text-sm font-medium [overflow-wrap:anywhere]">
          <ContextLink uri={target.to}>{target.to}</ContextLink>
          {target.compile_name && (
            <span className="block text-xs text-muted-foreground">
              {target.compile_name}
            </span>
          )}
        </h2>
        <Button
          variant="ghost"
          size="sm"
          disabled={mutation.isPending}
          aria-label={`${t('schedule.edit')}: ${configId}`}
          onClick={() =>
            void navigate({
              to: '/compile/new',
              search: target.compile_name
                ? { compileName: target.compile_name }
                : { target: target.to },
            })
          }
        >
          {t('schedule.edit')}
        </Button>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={switchId} className="text-sm font-medium">
          {t('schedule.autoUpdate')}
          <span className="sr-only">{`: ${configId}`}</span>
        </label>
        <Switch
          id={switchId}
          aria-label={`${t('schedule.autoUpdate')}: ${configId}`}
          checked={target.auto_update}
          disabled={mutation.isPending}
          onCheckedChange={(checked) => {
            if (checked) openEditor()
            else mutation.mutate(null)
          }}
        />
        <span
          className="flex items-center gap-2 text-xs text-muted-foreground"
          role="status"
        >
          {mutation.isPending && (
            <LoaderCircleIcon className="size-3 animate-spin" />
          )}
          {t(
            mutation.isPending
              ? 'schedule.saving'
              : target.auto_update
                ? 'schedule.active'
                : 'schedule.disabled',
          )}
        </span>
      </div>
      <dl className="grid gap-4 text-sm sm:grid-cols-3">
        <div className="space-y-1">
          <dt className="text-xs text-muted-foreground">
            {t('schedule.timing')}
          </dt>
          <dd className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>
              {schedule
                ? schedule.frequency === 'daily'
                  ? t('schedule.dailyAt', { time })
                  : t('schedule.weeklyAt', {
                      time,
                      weekday: t(`schedule.weekdays.${schedule.weekday}`),
                    })
                : t('schedule.noSchedule')}
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-auto px-1 py-0.5 text-xs text-muted-foreground"
              disabled={mutation.isPending}
              aria-label={`${t(target.auto_update ? 'schedule.adjust' : 'schedule.setUp')}: ${configId}`}
              onClick={openEditor}
            >
              <PencilIcon className="size-3" />
              {t(target.auto_update ? 'schedule.adjust' : 'schedule.setUp')}
            </Button>
          </dd>
          {(schedule || lastRun) && (
            <dd className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
              {timeZone}
            </dd>
          )}
        </div>
        <div className="space-y-1">
          <dt className="text-xs text-muted-foreground">
            {t('schedule.nextRun')}
          </dt>
          <dd>
            {validNextRun ? (
              <time dateTime={nextRun.toISOString()}>
                {formatTime(nextRun)}
              </time>
            ) : (
              t('schedule.notScheduled')
            )}
          </dd>
        </div>
        {target.last_run_time !== undefined && (
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">
              {t('schedule.lastRun')}
            </dt>
            <dd>
              {lastRun && !Number.isNaN(lastRun.getTime()) ? (
                <time dateTime={lastRun.toISOString()}>
                  {formatTime(lastRun)}
                </time>
              ) : (
                t('schedule.neverRun')
              )}
            </dd>
          </div>
        )}
        {target.running !== undefined && (
          <div className="space-y-1">
            <dt className="text-xs text-muted-foreground">
              {t('schedule.execution')}
            </dt>
            <dd>{t(target.running ? 'schedule.running' : 'schedule.idle')}</dd>
          </div>
        )}
      </dl>
      {!editing && mutation.isError && (
        <CompileError
          error={mutation.error}
          retry={() => mutation.mutate(null)}
        />
      )}
      {editing && (
        <ScheduleDialog
          target={target}
          pending={mutation.isPending}
          error={mutation.isError ? mutation.error : null}
          onClose={() => {
            if (!mutation.isPending) {
              mutation.reset()
              setEditing(false)
            }
          }}
          onSave={(value) => mutation.mutate(value)}
        />
      )}
    </li>
  )
}

function ScheduleDialog({
  target,
  pending,
  error,
  onClose,
  onSave,
}: {
  target: CompileConfigSummary
  pending: boolean
  error: unknown
  onClose: () => void
  onSave: (schedule: UpdateSchedule) => void
}) {
  const { t } = useTranslation('compile')
  const { identityScopeKey } = useAppConnection()
  const [schedule, setSchedule] = useState<UpdateSchedule>(defaultSchedule)
  const [filled, setFilled] = useState(false)
  const configId = target.compile_name ?? target.to
  const config = useQuery({
    queryKey: ['compile-config', identityScopeKey, configId],
    queryFn: ({ signal }) => fetchCompileConfig(configId, signal),
    staleTime: 0,
  })
  useEffect(() => {
    if (!config.isSuccess || !config.isFetchedAfterMount || filled) return
    setSchedule(config.data.update_schedule ?? defaultSchedule)
    setFilled(true)
  }, [config.data, config.isSuccess, config.isFetchedAfterMount, filled])

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {t(target.auto_update ? 'schedule.adjust' : 'schedule.turnOn')}
          </DialogTitle>
          <DialogDescription className="break-all">
            {target.compile_name ?? target.to}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault()
            if (filled && !pending && !config.isError) onSave(schedule)
          }}
        >
          {!filled && !config.isError && <CompileLoading />}
          {config.isError && (
            <CompileError
              error={config.error}
              retry={() => void config.refetch()}
            />
          )}
          {filled && (
            <fieldset disabled={pending}>
              <ScheduleFields
                enabled
                schedule={schedule}
                onEnabled={() => {}}
                onChange={setSchedule}
                showToggle={false}
              />
            </fieldset>
          )}
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t('schedule.disableHint')}
          </p>
          {error != null && <CompileError error={error} />}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={onClose}
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={!filled || pending || config.isError}
            >
              {pending && <LoaderCircleIcon className="size-4 animate-spin" />}
              {t(
                pending
                  ? 'schedule.saving'
                  : target.auto_update
                    ? 'schedule.save'
                    : 'schedule.turnOn',
              )}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
