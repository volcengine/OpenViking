// The admin API the OVSA control page reads (superagent/packages/daemon/src/admin-api.mjs).
// Values are what that surface reports; nothing here decides how the daemon runs.

export type AdminRuntimeOption = {
  id: string
  available: boolean
  worker: boolean
  defaultModel: string
  models: string[]
  efforts: string[]
  unavailableReason?: string
}

export type AdminStatus = {
  generatedAt: string
  revision: string
  daemon: {
    version: string | null
    instanceId: string | null
    pid: number
    uptimeSeconds: number | null
    status: string
    ready: boolean
    subscriber: string
    connectors: Record<string, { running?: boolean }>
  }
  router: {
    runtime: string | null
    model: string | null
    resolvedModel: string | null
    effort: string | null
    phase: string | null
    connected: boolean
    queued: number
  }
  workers: {
    runtime: string
    effectiveRuntime: string | null
    model: string
    effort: string
    slots: number | null
    reservedSlots: number | null
    inUse: number
    reservedInUse: number
  } | null
  tasks: {
    total: number
    live: AdminTask[]
    recent: AdminTask[]
  } | null
}

export type AdminTask = {
  id: string
  title: string
  status: string
  runtime: string | null
  round: number | null
  turns: number | null
  chatName: string | null
  startedAt: string | null
  createdAt: string | null
  report: { state: string; delivery: string } | null
}

export type AdminSettings = {
  revision: string
  router: { runtime: string; model: string; effort: string }
  worker: {
    runtime: string
    effectiveRuntime: string | null
    model: string
    effort: string
    slots: number | null
    reservedSlots: number | null
  } | null
  options: {
    runtimes: AdminRuntimeOption[]
    workerRuntimes: AdminRuntimeOption[]
    limits: {
      slots: { min: number; max: number }
      reservedSlots: { min: number; max: number }
    }
    follow: string
  }
  restartRequired: boolean
}

export type AdminSettingsStep = {
  key: string
  label: string
  ok: boolean
  text: string
}

export type AdminSettingsResult = {
  ok: boolean
  appliedAt: string
  steps: AdminSettingsStep[]
  settings: AdminSettings
}

export type AdminAuditEntry = {
  id: string
  at: string
  actor: string
  ok: boolean
  steps: { key: string; ok: boolean; text: string }[]
}
