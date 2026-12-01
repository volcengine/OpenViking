// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { SuperagentPage } from '#/features/superagent/page'
import type {
  AdminSettings,
  AdminStatus,
} from '#/features/superagent/lib/types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && options.count !== undefined ? `${key}:${options.count}` : key,
  }),
}))

const status: AdminStatus = {
  generatedAt: '2026-12-01T10:00:00.000Z',
  revision: 'aaaaaaaaaaaaaaaa',
  daemon: {
    version: '0.5.7-preview',
    instanceId: 'demo',
    pid: 42,
    uptimeSeconds: 3_725,
    status: 'ready',
    ready: true,
    subscriber: 'running',
    connectors: { lark: { running: true } },
  },
  router: {
    runtime: 'codex',
    model: 'gpt-x',
    resolvedModel: 'gpt-x-2026',
    effort: 'medium',
    phase: 'ready',
    connected: true,
    queued: 0,
  },
  workers: {
    runtime: 'router',
    effectiveRuntime: 'codex',
    model: '',
    effort: '',
    slots: 3,
    reservedSlots: 1,
    inUse: 1,
    reservedInUse: 0,
  },
  tasks: {
    total: 7,
    live: [
      {
        id: 't42',
        title: '查一下构建失败的原因',
        status: 'running',
        runtime: 'codex',
        round: 1,
        turns: 0,
        chatName: 'OVSA',
        startedAt: '2026-12-01T09:58:00.000Z',
        createdAt: '2026-12-01T09:57:00.000Z',
        report: null,
      },
    ],
    recent: [],
  },
}

const settings: AdminSettings = {
  revision: 'aaaaaaaaaaaaaaaa',
  router: { runtime: 'codex', model: 'gpt-x', effort: 'medium' },
  worker: {
    runtime: 'router',
    effectiveRuntime: 'codex',
    model: '',
    effort: '',
    slots: 3,
    reservedSlots: 1,
  },
  options: {
    runtimes: [
      {
        id: 'codex',
        available: true,
        worker: true,
        defaultModel: '',
        models: ['gpt-x', 'gpt-y'],
        efforts: ['low', 'medium', 'high'],
      },
    ],
    workerRuntimes: [
      {
        id: 'codex',
        available: true,
        worker: true,
        defaultModel: '',
        models: ['gpt-x', 'gpt-y'],
        efforts: ['low', 'medium', 'high'],
      },
    ],
    limits: { slots: { min: 1, max: 64 }, reservedSlots: { min: 0, max: 64 } },
    follow: 'router',
  },
  restartRequired: false,
}

function json(body: unknown, statusCode = 200) {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { 'content-type': 'application/json' },
  })
}

let calls: { url: string; method: string; body: unknown }[] = []

beforeEach(() => {
  calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body =
        typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ url, method, body })
      if (url.endsWith('/api/v1/admin/status')) return json(status)
      if (url.endsWith('/api/v1/admin/settings') && method === 'PUT') {
        const next = {
          ...settings,
          revision: 'bbbbbbbbbbbbbbbb',
          worker: { ...settings.worker!, slots: 5 },
        }
        return json({
          ok: true,
          appliedAt: '2026-12-01T10:01:00.000Z',
          steps: [
            {
              key: 'worker.slots',
              label: 'worker 槽位',
              ok: true,
              text: '槽位 5，跟进预留 2',
            },
          ],
          settings: next,
        })
      }
      if (url.endsWith('/api/v1/admin/settings')) return json(settings)
      if (url.includes('/api/v1/admin/audit')) return json({ entries: [] })
      return json({ error: 'not_found' }, 404)
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('shows the daemon status the admin API reports', async () => {
  render(<SuperagentPage />)
  expect(await screen.findByText('0.5.7-preview')).toBeTruthy()
  expect(screen.getByText('查一下构建失败的原因')).toBeTruthy()
  expect(screen.getByText('1 / 3')).toBeTruthy()
  // The page reads the admin API of the daemon, not the OpenViking service.
  expect(calls.some((call) => call.url.endsWith('/api/v1/admin/status'))).toBe(
    true,
  )
})

it('submits only what changed, with the revision it read', async () => {
  render(<SuperagentPage />)
  const slots = await screen.findByLabelText<HTMLInputElement>('settings.slots')
  fireEvent.change(slots, { target: { value: '5' } })
  fireEvent.click(screen.getByRole('button', { name: 'settings.apply' }))

  await waitFor(() =>
    expect(calls.some((call) => call.method === 'PUT')).toBe(true),
  )
  const put = calls.find((call) => call.method === 'PUT')!
  expect(put.body).toEqual({
    revision: 'aaaaaaaaaaaaaaaa',
    router: {},
    worker: { slots: 5 },
  })
  expect(await screen.findByText('worker 槽位')).toBeTruthy()
  expect(screen.getByLabelText<HTMLInputElement>('settings.slots').value).toBe(
    '5',
  )
})

it('explains an unreachable daemon instead of pretending it is up', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }),
  )
  render(<SuperagentPage />)
  expect(await screen.findByText('errors.unreachable')).toBeTruthy()
  expect(screen.queryByText('0.5.7-preview')).toBeNull()
})
