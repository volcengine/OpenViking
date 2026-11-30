// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  Outlet,
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import {
  act,
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { UpstreamsPage } from '#/features/admin/gateway/components/upstreams-page'
import type * as Api from '#/features/admin/gateway/lib/api'
import type { Upstream, UpstreamInput } from '#/features/admin/gateway/lib/api'
import { GatewayError } from '#/features/admin/gateway/lib/api'
import { UPSTREAM_DEFAULTS } from '#/features/admin/gateway/lib/upstream-schema'

const api = vi.hoisted(() => ({
  getAccess: vi.fn(),
  listUpstreams: vi.fn(),
  listKeys: vi.fn(),
  saveUpstream: vi.fn(),
}))
const toast = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      typeof values?.name === 'string' ? `${key} ${values.name}` : key,
    i18n: { resolvedLanguage: 'en' },
  }),
}))
vi.mock('sonner', () => ({ toast }))
vi.mock('#/features/connection/hooks/use-studio-service', () => ({
  useStudioService: () => ({ ready: true, provider: 'opensource' }),
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({
    connection: {
      baseUrl: 'https://ov.example.com',
      accountId: 'acme',
      userId: 'admin',
      apiKey: '',
      adminApiKey: 'admin-key',
    },
    connectionRole: 'admin',
    isConnectionRoleLoading: false,
    serverMode: 'api_key',
  }),
}))
vi.mock('#/features/admin/gateway/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof Api>()),
  ...api,
}))

const initial: Upstream[] = ['Zulu', 'Alpha', 'Middle'].map((name, index) => ({
  ...UPSTREAM_DEFAULTS,
  id: `u${index + 1}`,
  revision: 1,
  name,
  priority: 3 - index,
  base_url: 'https://upstream.example/v1',
  models: index === 0 ? [] : ['gpt-5'],
  has_api_key: true,
  header_names: ['X-Provider'],
}))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function mount() {
  const root = createRootRoute({ component: Outlet })
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/admin/gateway/upstreams',
        component: UpstreamsPage,
      }),
    ]),
    history: createMemoryHistory({
      initialEntries: ['/admin/gateway/upstreams'],
    }),
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
}

const handle = (name: string) =>
  screen.getByRole('button', { name: `upstreams.order.handle ${name}` })

const rowNames = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getByRole('link').textContent)

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  for (const mock of [...Object.values(api), ...Object.values(toast)])
    mock.mockReset()
  api.getAccess.mockResolvedValue({ can_write_objects: true })
  api.listUpstreams.mockResolvedValue([...initial].reverse())
  api.listKeys.mockResolvedValue([])
  api.saveUpstream.mockImplementation(
    (_connection, id: string, input: UpstreamInput) =>
      Promise.resolve({ ...input, id }),
  )
})
afterEach(cleanup)

describe('upstream routing order', () => {
  it('shows routing order, the account-wide shadow warning, and no priority column', async () => {
    mount()
    await screen.findByText('Zulu')
    expect(rowNames()).toEqual(['Zulu', 'Alpha', 'Middle'])
    expect(screen.queryByText('upstreams.columns.priority')).toBeNull()
    expect(screen.getByText('upstreams.order.description')).toBeTruthy()
    const warnings = screen.getAllByText('upstreams.models.shadow')
    expect(warnings).toHaveLength(1)
    expect(warnings[0].closest('tr')?.textContent).toContain('Zulu')
  })

  it('moves by keyboard optimistically, saves only changed rows, and guards boundaries', async () => {
    const saved = deferred<Upstream>()
    api.saveUpstream.mockReturnValue(saved.promise)
    mount()
    await screen.findByText('Zulu')
    fireEvent.keyDown(handle('Zulu'), { key: 'ArrowUp' })
    fireEvent.keyDown(handle('Middle'), { key: 'ArrowDown' })
    expect(api.saveUpstream).not.toHaveBeenCalled()

    handle('Alpha').focus()
    fireEvent.keyDown(handle('Alpha'), { key: 'ArrowUp' })
    await waitFor(() => expect(api.saveUpstream).toHaveBeenCalledTimes(2))
    expect(rowNames()).toEqual(['Alpha', 'Zulu', 'Middle'])
    expect(
      api.saveUpstream.mock.calls.map(([, id, body]) => [id, body.priority]),
    ).toEqual([
      ['u2', 3],
      ['u1', 2],
    ])
    for (const [, , body] of api.saveUpstream.mock.calls) {
      expect(body.api_key).toBe('')
      expect(body.headers).toEqual({ 'X-Provider': '' })
      expect(body).not.toHaveProperty('has_api_key')
      expect(body).not.toHaveProperty('revision')
    }
    expect(handle('Alpha').getAttribute('aria-disabled')).toBe('true')
    expect(document.activeElement).toBe(handle('Alpha'))
    expect(api.listUpstreams).toHaveBeenCalledTimes(1)

    api.listUpstreams.mockResolvedValue([
      { ...initial[0], priority: 2 },
      { ...initial[1], priority: 3 },
      initial[2],
    ])
    await act(async () => saved.resolve(initial[0]))
    await waitFor(() =>
      expect(handle('Alpha').getAttribute('aria-disabled')).toBe('false'),
    )
    expect(document.activeElement).toBe(handle('Alpha'))
    expect(rowNames()).toEqual(['Alpha', 'Zulu', 'Middle'])
    expect(api.listUpstreams).toHaveBeenCalledTimes(2)
  })

  it('waits for every save before reconciling a partial failure', async () => {
    const first = deferred<Upstream>()
    const second = deferred<Upstream>()
    api.saveUpstream
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    mount()
    await screen.findByText('Zulu')
    fireEvent.keyDown(handle('Alpha'), { key: 'ArrowUp' })
    await waitFor(() => expect(api.saveUpstream).toHaveBeenCalledTimes(2))
    await act(async () => first.reject(new GatewayError('unavailable', 503)))
    expect(api.listUpstreams).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
    expect(rowNames()).toEqual(['Alpha', 'Zulu', 'Middle'])
    // Only the second PUT saved. The gateway order, including its tie break, wins.
    api.listUpstreams.mockResolvedValue([
      { ...initial[0], priority: 2 },
      initial[1],
      initial[2],
    ])
    await act(async () => second.resolve(initial[0]))
    await waitFor(() => expect(api.listUpstreams).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(rowNames()).toEqual(['Zulu', 'Alpha', 'Middle']))
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it('starts native dragging from the handle, drops on a row, and supports cancellation', async () => {
    const saved = deferred<Upstream>()
    api.saveUpstream.mockReturnValue(saved.promise)
    mount()
    await screen.findByText('Zulu')
    const transfer = {
      setData: vi.fn(),
      setDragImage: vi.fn(),
      effectAllowed: '',
      dropEffect: '',
    }
    const source = handle('Middle')
    const target = handle('Zulu').closest('tr')!
    expect(source.getAttribute('draggable')).toBe('true')
    expect(source.closest('tr')?.hasAttribute('draggable')).toBe(false)
    fireEvent.dragStart(within(target).getByRole('link'), {
      dataTransfer: transfer,
    })
    fireEvent.drop(source.closest('tr')!, { dataTransfer: transfer })
    expect(api.saveUpstream).not.toHaveBeenCalled()
    const start = createEvent.dragStart(source, { dataTransfer: transfer })
    Object.defineProperties(start, {
      clientX: { value: 20 },
      clientY: { value: 10 },
    })
    fireEvent(source, start)
    expect(transfer.setDragImage).toHaveBeenCalledWith(
      source.closest('tr'),
      20,
      10,
    )
    fireEvent.dragEnd(source)
    fireEvent.drop(target, { dataTransfer: transfer })
    expect(api.saveUpstream).not.toHaveBeenCalled()

    fireEvent.dragStart(source, { dataTransfer: transfer })
    fireEvent.dragOver(target, { dataTransfer: transfer })
    expect(transfer.dropEffect).toBe('move')
    fireEvent.drop(target, { dataTransfer: transfer })
    await waitFor(() => expect(api.saveUpstream).toHaveBeenCalledTimes(3))
    expect(rowNames()).toEqual(['Middle', 'Zulu', 'Alpha'])
    await act(async () => saved.resolve(initial[0]))
  })

  it('provides row menu moves with disabled boundary actions', async () => {
    mount()
    await screen.findByText('Zulu')
    fireEvent.click(
      within(handle('Zulu').closest('tr')!).getByRole('button', {
        name: 'actions.more',
      }),
    )
    const up = await screen.findByRole('menuitem', {
      name: 'upstreams.order.moveUp',
    })
    expect(up.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'upstreams.order.moveDown' }),
    )
    await waitFor(() => expect(api.saveUpstream).toHaveBeenCalledTimes(2))
  })
})
