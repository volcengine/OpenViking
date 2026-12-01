import {
  AlertCircleIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CpuIcon,
  LayersIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  ServerIcon,
  Settings2Icon,
  WifiOffIcon,
} from 'lucide-react'
import * as React from 'react'
import { useTranslation } from 'react-i18next'

import { formatDateTime } from '#/i18n/format'

import type { AdminConnection } from '#/features/superagent/lib/api'
import {
  AdminApiError,
  defaultAdminBaseUrl,
  fetchAdminAudit,
  fetchAdminSettings,
  fetchAdminStatus,
  loadAdminConnection,
  saveAdminConnection,
  saveAdminSettings,
} from '#/features/superagent/lib/api'
import type {
  AdminAuditEntry,
  AdminSettings,
  AdminSettingsStep,
  AdminStatus,
  AdminTask,
} from '#/features/superagent/lib/types'
import { Badge } from '#/shared/ui/badge'
import { Button } from '#/shared/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '#/shared/ui/card'
import { Input } from '#/shared/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '#/shared/ui/select'
import { Separator } from '#/shared/ui/separator'

type SettingsForm = {
  routerRuntime: string
  routerModel: string
  routerEffort: string
  workerRuntime: string
  workerModel: string
  workerEffort: string
  slots: string
  reservedSlots: string
}

function formFrom(settings: AdminSettings): SettingsForm {
  return {
    routerRuntime: settings.router.runtime,
    routerModel: '',
    routerEffort: settings.router.effort,
    workerRuntime: settings.worker?.runtime ?? settings.options.follow,
    workerModel: '',
    workerEffort: settings.worker?.effort ?? '',
    slots:
      settings.worker?.slots === null || settings.worker?.slots === undefined
        ? ''
        : String(settings.worker.slots),
    reservedSlots:
      settings.worker?.reservedSlots === null ||
      settings.worker?.reservedSlots === undefined
        ? ''
        : String(settings.worker.reservedSlots),
  }
}

function runtimeOption(settings: AdminSettings, id: string) {
  return settings.options.runtimes.find((entry) => entry.id === id)
}

function modelsFor(settings: AdminSettings, runtime: string): string[] {
  const option = runtimeOption(settings, runtime)
  return option ? option.models : []
}

function effortsFor(settings: AdminSettings, runtime: string): string[] {
  const option = runtimeOption(settings, runtime)
  return option?.efforts ?? []
}

function formatUptime(
  seconds: number | null,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (seconds === null || !Number.isFinite(seconds)) return '—'
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  if (days > 0) {
    return `${t('units.days', { count: days })} ${t('units.hours', { count: hours })}`
  }
  if (hours > 0) {
    return `${t('units.hours', { count: hours })} ${t('units.minutes', { count: minutes })}`
  }
  if (minutes > 0) return t('units.minutes', { count: minutes })
  return t('units.seconds', { count: Math.max(0, seconds) })
}

function formatClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '—'
  return formatDateTime(date, { hour: '2-digit', minute: '2-digit' })
}

function statusTone(status: string): 'default' | 'secondary' | 'destructive' {
  if (status === 'ready') return 'default'
  if (['starting', 'degraded', 'working', 'switching'].includes(status))
    return 'secondary'
  return 'destructive'
}

function Fact({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="truncate text-right font-medium">{value ?? '—'}</span>
    </div>
  )
}

function StatusCards({
  status,
  t,
}: {
  status: AdminStatus
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  const running = Object.entries(status.daemon.connectors)
    .filter(([, entry]) => entry.running)
    .map(([id]) => id)
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ServerIcon className="size-4" />
            {t('daemon.title')}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Fact
            label={t('daemon.status')}
            value={
              <Badge variant={statusTone(status.daemon.status)}>
                {status.daemon.status}
              </Badge>
            }
          />
          <Fact label={t('daemon.version')} value={status.daemon.version} />
          <Fact label={t('daemon.instance')} value={status.daemon.instanceId} />
          <Fact
            label={t('daemon.uptime')}
            value={formatUptime(status.daemon.uptimeSeconds, t)}
          />
          <Fact
            label={t('daemon.connectors')}
            value={running.length ? running.join(' · ') : t('daemon.stopped')}
          />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CpuIcon className="size-4" />
            {t('router.title')}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Fact label={t('router.runtime')} value={status.router.runtime} />
          <Fact label={t('router.model')} value={status.router.model} />
          <Fact
            label={t('router.effort')}
            value={status.router.effort ?? '—'}
          />
          <Fact
            label={t('router.session')}
            value={
              status.router.connected
                ? t('router.connected')
                : t('router.disconnected')
            }
          />
          <Fact
            label={t('router.queued')}
            value={String(status.router.queued)}
          />
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <LayersIcon className="size-4" />
            {t('workers.title')}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {status.workers ? (
            <>
              <Fact
                label={t('workers.runtime')}
                value={
                  status.workers.runtime === 'router'
                    ? `${t('workers.followRouter')} (${status.workers.effectiveRuntime ?? '—'})`
                    : status.workers.runtime
                }
              />
              <Fact
                label={t('workers.model')}
                value={status.workers.model || t('workers.cliDefault')}
              />
              <Fact
                label={t('workers.slots')}
                value={`${status.workers.inUse} / ${status.workers.slots ?? '—'}`}
              />
              <Fact
                label={t('workers.reserved')}
                value={`${status.workers.reservedInUse} / ${status.workers.reservedSlots ?? '—'}`}
              />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t('workers.none')}</p>
          )}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CircleDashedIcon className="size-4" />
            {t('tasks.title')}
          </CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          <Fact
            label={t('tasks.live')}
            value={String(status.tasks?.live.length ?? 0)}
          />
          <Fact
            label={t('tasks.total')}
            value={String(status.tasks?.total ?? 0)}
          />
          <Fact
            label={t('tasks.recent')}
            value={String(status.tasks?.recent.length ?? 0)}
          />
        </CardContent>
      </Card>
    </div>
  )
}

function TaskList({
  title,
  tasks,
  t,
}: {
  title: string
  tasks: AdminTask[]
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        {tasks.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('tasks.none')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {tasks.map((task) => (
              <li
                key={task.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm"
              >
                <Badge variant={statusTone(task.status)}>{task.status}</Badge>
                <span className="font-mono text-xs text-muted-foreground">
                  {task.id}
                </span>
                <span className="min-w-0 flex-1 truncate">{task.title}</span>
                {task.runtime ? (
                  <span className="text-xs text-muted-foreground">
                    {task.runtime}
                  </span>
                ) : null}
                {task.round && task.round > 1 ? (
                  <span className="text-xs text-muted-foreground">
                    {t('tasks.round', { round: task.round })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

function StepsResult({
  steps,
  t,
}: {
  steps: AdminSettingsStep[]
  t: (key: string, options?: Record<string, unknown>) => string
}) {
  if (steps.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">{t('settings.noChange')}</p>
    )
  }
  return (
    <ul className="flex flex-col gap-1 text-sm">
      {steps.map((step) => (
        <li key={step.key} className="flex items-start gap-2">
          {step.ok ? (
            <CheckCircle2Icon className="mt-0.5 size-4 text-emerald-600" />
          ) : (
            <AlertCircleIcon className="mt-0.5 size-4 text-destructive" />
          )}
          <span className="text-muted-foreground">{step.label}</span>
          <span className="min-w-0 flex-1">{step.text}</span>
        </li>
      ))}
    </ul>
  )
}

export function SuperagentPage() {
  const { t } = useTranslation('superagent')
  const [connection, setConnection] = React.useState<AdminConnection>(() =>
    loadAdminConnection(),
  )
  const [draft, setDraft] = React.useState<AdminConnection>(connection)
  const [status, setStatus] = React.useState<AdminStatus | null>(null)
  const [settings, setSettings] = React.useState<AdminSettings | null>(null)
  const [audit, setAudit] = React.useState<AdminAuditEntry[]>([])
  const [form, setForm] = React.useState<SettingsForm | null>(null)
  const [failure, setFailure] = React.useState<AdminApiError | null>(null)
  const [notice, setNotice] = React.useState<'stale' | null>(null)
  const [connecting, setConnecting] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const [steps, setSteps] = React.useState<AdminSettingsStep[] | null>(null)
  const [stepsOk, setStepsOk] = React.useState(true)

  const load = React.useCallback(async (next: AdminConnection) => {
    const [statusValue, settingsValue] = await Promise.all([
      fetchAdminStatus(next),
      fetchAdminSettings(next),
    ])
    setStatus(statusValue)
    setSettings(settingsValue)
    setForm(formFrom(settingsValue))
    setFailure(null)
    void fetchAdminAudit(next, 10)
      .then((value) => setAudit(value.entries))
      .catch(() => setAudit([]))
  }, [])

  const connect = React.useCallback(
    async (next: AdminConnection) => {
      setConnecting(true)
      try {
        await load(next)
        setConnection(next)
        saveAdminConnection(next)
        setNotice(null)
      } catch (error) {
        const apiError =
          error instanceof AdminApiError
            ? error
            : new AdminApiError(String(error), 0, 'unknown')
        setFailure(apiError)
        setStatus(null)
        setSettings(null)
        setForm(null)
      } finally {
        setConnecting(false)
      }
    },
    [load],
  )

  React.useEffect(() => {
    void connect(loadAdminConnection())
    // Connect once with what this browser remembers; later connections go
    // through the button.
  }, [])

  // Status only: a running task list should move without disturbing a form
  // the operator is filling in.
  React.useEffect(() => {
    if (!status) return
    const timer = setInterval(() => {
      fetchAdminStatus(connection)
        .then(setStatus)
        .catch(() => {
          // A daemon restart is expected here; the next tick reconnects.
        })
    }, 10_000)
    return () => clearInterval(timer)
  }, [connection, status])

  const routerRuntime = form?.routerRuntime ?? settings?.router.runtime ?? ''
  const workerFollow = settings?.options.follow ?? 'router'
  const workerRuntime =
    !form || form.workerRuntime === workerFollow
      ? routerRuntime
      : form.workerRuntime

  const update = (patch: Partial<SettingsForm>) =>
    setForm((current) => (current ? { ...current, ...patch } : current))

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!settings || !form) return
    const body: {
      revision: string
      router: Partial<{ runtime: string; model: string; effort: string }>
      worker: Partial<{
        runtime: string
        model: string
        effort: string
        slots: number
        reservedSlots: number
      }>
    } = { revision: settings.revision, router: {}, worker: {} }
    if (form.routerRuntime && form.routerRuntime !== settings.router.runtime) {
      body.router.runtime = form.routerRuntime
    }
    if (
      form.routerModel.trim() &&
      form.routerModel.trim() !== settings.router.model
    ) {
      body.router.model = form.routerModel.trim()
    }
    if (form.routerEffort && form.routerEffort !== settings.router.effort) {
      body.router.effort = form.routerEffort
    }
    if (settings.worker) {
      if (form.workerRuntime !== settings.worker.runtime) {
        body.worker.runtime = form.workerRuntime
      }
      if (
        form.workerModel.trim() &&
        form.workerModel.trim() !== settings.worker.model
      ) {
        body.worker.model = form.workerModel.trim()
      }
      if (form.workerEffort && form.workerEffort !== settings.worker.effort) {
        body.worker.effort = form.workerEffort
      }
      const slots = Number.parseInt(form.slots, 10)
      if (Number.isInteger(slots) && slots !== settings.worker.slots) {
        body.worker.slots = slots
      }
      const reservedSlots = Number.parseInt(form.reservedSlots, 10)
      if (
        Number.isInteger(reservedSlots) &&
        reservedSlots !== settings.worker.reservedSlots
      ) {
        body.worker.reservedSlots = reservedSlots
      }
    }
    setSaving(true)
    setNotice(null)
    try {
      const result = await saveAdminSettings(connection, body)
      setSettings(result.settings)
      setForm(formFrom(result.settings))
      setSteps(result.steps)
      setStepsOk(result.ok)
      void fetchAdminAudit(connection, 10)
        .then((value) => setAudit(value.entries))
        .catch(() => setAudit([]))
      void fetchAdminStatus(connection)
        .then(setStatus)
        .catch(() => {})
    } catch (error) {
      if (error instanceof AdminApiError && error.status === 409) {
        setNotice('stale')
        await fetchAdminSettings(connection)
          .then((value) => {
            setSettings(value)
            setForm(formFrom(value))
          })
          .catch(() => {})
      } else if (error instanceof AdminApiError && error.status === 401) {
        setFailure(error)
      } else {
        setFailure(
          error instanceof AdminApiError
            ? error
            : new AdminApiError(String(error), 0, 'unknown'),
        )
      }
    } finally {
      setSaving(false)
    }
  }

  const failureText = failure
    ? failure.status === 401
      ? t('errors.unauthorized')
      : failure.code === 'unreachable'
        ? t('errors.unreachable', { address: connection.baseUrl })
        : t('errors.generic', { message: failure.message })
    : null

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={status ? 'default' : 'secondary'}>
            {status ? t('state.connected') : t('state.notConnected')}
          </Badge>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={connecting || !connection.baseUrl}
            onClick={() => void connect(connection)}
          >
            <RefreshCwIcon className="size-4" />
            {connecting ? t('connection.connecting') : t('connection.connect')}
          </Button>
        </div>
      </header>

      {!status ? (
        <Card size="sm">
          <CardHeader>
            <CardTitle>{t('connection.address')}</CardTitle>
            <CardDescription>{t('connection.addressHint')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault()
                void connect({
                  baseUrl: draft.baseUrl.trim() || defaultAdminBaseUrl(),
                  token: draft.token,
                })
              }}
            >
              <div className="grid gap-3 md:grid-cols-2">
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">
                    {t('connection.address')}
                  </span>
                  <Input
                    value={draft.baseUrl}
                    onChange={(event) =>
                      setDraft({ ...draft, baseUrl: event.target.value })
                    }
                    placeholder={defaultAdminBaseUrl()}
                    aria-label={t('connection.address')}
                    autoComplete="off"
                  />
                </label>
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">
                    {t('connection.token')}
                  </span>
                  <Input
                    value={draft.token}
                    onChange={(event) =>
                      setDraft({ ...draft, token: event.target.value })
                    }
                    type="password"
                    aria-label={t('connection.token')}
                    autoComplete="off"
                  />
                </label>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('connection.tokenHint')}
              </p>
              <div>
                <Button type="submit" disabled={connecting}>
                  {connecting ? (
                    <LoaderCircleIcon className="size-4 animate-spin" />
                  ) : (
                    <WifiOffIcon className="size-4" />
                  )}
                  {connecting
                    ? t('connection.connecting')
                    : t('connection.connect')}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      ) : null}

      {failureText ? (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
          <AlertCircleIcon className="mt-0.5 size-4 text-destructive" />
          <span>{failureText}</span>
        </div>
      ) : null}

      {notice === 'stale' ? (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
          {t('settings.staleReload')}
        </div>
      ) : null}

      {status ? (
        <>
          <StatusCards status={status} t={t} />
          <div className="grid gap-4 md:grid-cols-2">
            <TaskList
              title={t('tasks.live')}
              tasks={status.tasks?.live ?? []}
              t={t}
            />
            <TaskList
              title={t('tasks.recent')}
              tasks={status.tasks?.recent ?? []}
              t={t}
            />
          </div>
        </>
      ) : null}

      {settings && form ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Settings2Icon className="size-4" />
              {t('settings.title')}
            </CardTitle>
            <CardDescription>{t('settings.description')}</CardDescription>
          </CardHeader>
          <CardContent>
            <form className="flex flex-col gap-4" onSubmit={submit}>
              <div className="grid gap-3 md:grid-cols-3">
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">
                    {t('settings.routerSection')} · {t('settings.runtime')}
                  </span>
                  <Select
                    value={form.routerRuntime}
                    onValueChange={(value) =>
                      update({
                        routerRuntime: value ?? '',
                        routerModel: '',
                        routerEffort: '',
                      })
                    }
                  >
                    <SelectTrigger aria-label={t('settings.routerSection')}>
                      <SelectValue>{form.routerRuntime}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {settings.options.runtimes.map((option) => (
                        <SelectItem key={option.id} value={option.id}>
                          {option.available
                            ? option.id
                            : `${option.id} (${t('settings.availability')})`}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">
                    {t('settings.routerSection')} · {t('settings.model')}
                  </span>
                  <Input
                    value={form.routerModel}
                    onChange={(event) =>
                      update({ routerModel: event.target.value })
                    }
                    placeholder={
                      settings.router.model || t('settings.modelHint')
                    }
                    aria-label={`${t('settings.routerSection')} ${t('settings.model')}`}
                    list="superagent-router-models"
                    autoComplete="off"
                  />
                  <datalist id="superagent-router-models">
                    {modelsFor(settings, routerRuntime).map((id) => (
                      <option key={id} value={id} />
                    ))}
                  </datalist>
                </label>
                <label className="flex flex-col gap-1 text-sm">
                  <span className="text-muted-foreground">
                    {t('settings.routerSection')} · {t('settings.effort')}
                  </span>
                  <Select
                    value={form.routerEffort}
                    onValueChange={(value) =>
                      update({ routerEffort: value ?? '' })
                    }
                  >
                    <SelectTrigger aria-label={t('settings.effort')}>
                      <SelectValue>{form.routerEffort || '—'}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {effortsFor(settings, routerRuntime).map((level) => (
                        <SelectItem key={level} value={level}>
                          {level}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </label>
              </div>

              <Separator />

              {settings.worker ? (
                <div className="grid gap-3 md:grid-cols-3">
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('settings.workerSection')} · {t('settings.runtime')}
                    </span>
                    <Select
                      value={form.workerRuntime}
                      onValueChange={(value) =>
                        update({
                          workerRuntime: value ?? workerFollow,
                          workerModel: '',
                          workerEffort: '',
                        })
                      }
                    >
                      <SelectTrigger aria-label={t('settings.workerSection')}>
                        <SelectValue>
                          {form.workerRuntime === workerFollow
                            ? t('workers.followRouter')
                            : form.workerRuntime}
                        </SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={workerFollow}>
                          {t('workers.followRouter')}
                        </SelectItem>
                        {settings.options.workerRuntimes.map((option) => (
                          <SelectItem key={option.id} value={option.id}>
                            {option.available
                              ? option.id
                              : `${option.id} (${t('settings.availability')})`}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('settings.workerSection')} · {t('settings.model')}
                    </span>
                    <Input
                      value={form.workerModel}
                      onChange={(event) =>
                        update({ workerModel: event.target.value })
                      }
                      placeholder={
                        settings.worker.model || t('workers.cliDefault')
                      }
                      aria-label={`${t('settings.workerSection')} ${t('settings.model')}`}
                      list="superagent-worker-models"
                      autoComplete="off"
                    />
                    <datalist id="superagent-worker-models">
                      {modelsFor(settings, workerRuntime).map((id) => (
                        <option key={id} value={id} />
                      ))}
                    </datalist>
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('settings.workerSection')} · {t('settings.effort')}
                    </span>
                    <Select
                      value={form.workerEffort}
                      onValueChange={(value) =>
                        update({ workerEffort: value ?? '' })
                      }
                    >
                      <SelectTrigger aria-label={t('settings.effort')}>
                        <SelectValue>{form.workerEffort || '—'}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        {effortsFor(settings, workerRuntime).map((level) => (
                          <SelectItem key={level} value={level}>
                            {level}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('settings.slots')}
                    </span>
                    <Input
                      value={form.slots}
                      onChange={(event) =>
                        update({ slots: event.target.value })
                      }
                      inputMode="numeric"
                      aria-label={t('settings.slots')}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-sm">
                    <span className="text-muted-foreground">
                      {t('settings.reservedSlots')}
                    </span>
                    <Input
                      value={form.reservedSlots}
                      onChange={(event) =>
                        update({ reservedSlots: event.target.value })
                      }
                      inputMode="numeric"
                      aria-label={t('settings.reservedSlots')}
                    />
                  </label>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {t('workers.none')}
                </p>
              )}

              <p className="text-xs text-muted-foreground">
                {t('settings.scopeHint')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('settings.effectNote')}
              </p>

              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" disabled={saving}>
                  {saving ? (
                    <LoaderCircleIcon className="size-4 animate-spin" />
                  ) : null}
                  {saving ? t('settings.applying') : t('settings.apply')}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {t('settings.restartNote')}
                </span>
              </div>

              {steps ? (
                <div className="flex flex-col gap-2">
                  <span className="text-sm font-medium">
                    {stepsOk ? t('settings.applied') : t('settings.partial')}
                  </span>
                  <StepsResult steps={steps} t={t} />
                </div>
              ) : null}
            </form>
          </CardContent>
        </Card>
      ) : null}

      {status ? (
        <Card size="sm">
          <CardHeader>
            <CardTitle>{t('audit.title')}</CardTitle>
          </CardHeader>
          <CardContent>
            {audit.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {t('audit.empty')}
              </p>
            ) : (
              <ul className="flex flex-col gap-2 text-sm">
                {audit.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <span className="font-mono text-xs text-muted-foreground">
                      {formatClock(entry.at)}
                    </span>
                    <Badge variant={entry.ok ? 'default' : 'destructive'}>
                      {entry.ok ? t('audit.ok') : t('audit.failed')}
                    </Badge>
                    <span className="text-muted-foreground">
                      {entry.steps.map((step) => step.key).join(' · ')}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
