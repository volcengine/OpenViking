import { revokeUser } from '#/features/connection/lib/forget-user'
// @vitest-environment jsdom
import {
  AppConnectionProvider,
  useAppConnection,
} from '#/features/connection/hooks/use-app-connection'
import type { ConnectionProfiles } from '#/features/connection/lib/profiles'
import { ovClient } from '#/shared/api/ov-client/index'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  path: '/home',
  gate: undefined as Promise<void> | undefined,
  navigate: vi.fn(),
  requests: [] as { path: string; key?: string }[],
}))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useRouterState: () => mocks.path,
}))
vi.mock('#/features/connection/lib/credential-storage', () => ({
  flushCredentialStorage: async () => {},
  readCredentialStorage: (key: string) => localStorage.getItem(key),
  writeCredentialStorage: (
    key: string,
    value: string,
    merge?: (stored: string | null, incoming: string) => string,
  ) => {
    localStorage.setItem(
      key,
      merge ? merge(localStorage.getItem(key), value) : value,
    )
  },
}))
vi.mock('#/features/connection/lib/health', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  fetchServerHealth: async (
    _url: string,
    headers: Record<string, string> = {},
  ) => {
    const key = headers['X-API-Key']
    mocks.requests.push({ path: mocks.path, key })
    if (key === 'bob-key') await mocks.gate
    return {
      status: 'ok',
      version: 'test',
      auth_mode: 'api_key',
      ...(key === 'root'
        ? { role: 'root', account_id: 'default', user_id: 'default' }
        : key === 'admin-a'
          ? { role: 'admin', account_id: 'a', user_id: 'manager' }
          : key
            ? {
                role: 'user',
                account_id: key === 'bob-key' ? 'b' : 'a',
                user_id: key === 'bob-key' ? 'bob' : 'alice',
              }
            : {}),
    }
  },
}))
const base = {
  serviceSelection: 'opensource' as const,
  baseUrl: 'http://ov.test',
  accountId: 'a',
  userId: 'alice',
  apiKey: 'alice-key',
  adminApiKey: 'root',
}
let api!: ReturnType<typeof useAppConnection>
function Capture() {
  api = useAppConnection()
  return null
}
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
})
const tree = () => (
  <QueryClientProvider client={client}>
    <AppConnectionProvider>
      <Capture />
    </AppConnectionProvider>
  </QueryClientProvider>
)
async function settled(role: string) {
  await waitFor(() => expect(api.serverMode).toBe('api_key'))
  await waitFor(() => expect(api.isConnectionRoleLoading).toBe(false))
  await waitFor(() => expect(api.connectionRole).toBe(role))
}
beforeEach(() => {
  mocks.path = '/home'
  mocks.navigate.mockReset()
  mocks.requests = []
  mocks.gate = undefined
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  client.clear()
  localStorage.clear()
})
function seed(extra: ConnectionProfiles['profiles'] = [], connection = base) {
  localStorage.setItem(
    'ov_console_connection_profiles',
    JSON.stringify({
      activeId: 'main',
      profiles: [{ id: 'main', name: 'OV', connection }, ...extra],
    }),
  )
}
const bob = { accountId: 'b', userId: 'bob', apiKey: 'bob-key' }
const cleared = { apiKey: '', userId: '', adminApiKey: 'root' }
const catalog = () => localStorage.getItem('ov_console_connection_profiles')
async function openAdmin() {
  seed()
  mocks.path = '/admin/users'
  const view = render(tree())
  await settled('root')
  return view
}
it.each(['delete', 'rename'])(
  'preserves another window’s fallback on %s',
  async (action) => {
    await openAdmin()
    const newer = JSON.stringify({
      ...base,
      userId: 'carol',
      apiKey: 'carol-key',
    })
    localStorage.setItem('ov_console_connection', newer)
    act(() => {
      if (action === 'delete') api.forgetDeletedUser(base, 'a', 'alice')
      else {
        revokeUser(base)
        api.saveProfile({ ...api.profiles[0], name: 'renamed' })
      }
    })
    await settled('root')
    expect(api.connection.userId).toBe('')
    expect(localStorage.getItem('ov_console_connection')).toBe(newer)
  },
)
it.each([true, false])(
  'cleans the live identity even if the switch has rendered: %s',
  async (rendered) => {
    const view = await openAdmin()
    const finish = api.forgetDeletedUser
    const select = () => api.switchIdentity(bob)
    if (rendered) {
      await act(select)
      await settled('root')
      expect(api.connection.userId).toBe('bob')
    }
    await act(async () => {
      if (!rendered) await select()
      finish(base, 'b', 'bob')
    })
    expect(api.connection).toMatchObject(cleared)
    expect(ovClient.getConnection()).toMatchObject(cleared)
    expect(
      JSON.parse(localStorage.getItem('ov_console_connection')!),
    ).toMatchObject(cleared)
    mocks.path = '/home'
    view.rerender(tree())
    await waitFor(() => expect(api.serverMode).toBe('api_key'))
    expect(api.connection.userId).not.toBe('bob')
    expect(catalog()).not.toContain('bob-key')
  },
)
it.each([true, false])(
  'merges a concurrent workbench selection when editing a profile (data change: %s)',
  async (dataChange) => {
    const other = {
      id: 'other',
      name: 'Other',
      connection: { ...base, adminApiKey: 'admin-a' },
    }
    seed([other])
    render(tree())
    await settled('user')
    const key = 'ov_console_connection_profiles'
    const stored = JSON.parse(localStorage.getItem(key)!)
    const selection = { accountId: 'b', userId: 'bob', apiKey: 'bob-key' }
    stored.profiles[1].workbenchIdentity = selection
    localStorage.setItem(key, JSON.stringify(stored))
    const connection = dataChange
      ? { ...other.connection, userId: 'carol', apiKey: 'carol-key' }
      : { ...other.connection, adminApiKey: 'new-admin' }
    act(() => api.saveProfile({ ...other, connection }))
    const saved = JSON.parse(localStorage.getItem(key)!).profiles[1]
    expect(saved.workbenchIdentity ?? saved.connection).toMatchObject(
      dataChange ? connection : selection,
    )
  },
)

it('keeps a user workspace while Root manages another Account and restores both surfaces after reload', async () => {
  seed()
  const view = render(tree())
  await settled('user')
  mocks.path = '/admin/users'
  view.rerender(tree())
  await settled('root')
  await act(() => api.switchManagementAccount('b', { preserveProfile: true }))
  await waitFor(() => expect(api.connection.accountId).toBe('b'))
  expect(api.connection.apiKey).toBe('')
  await act(() =>
    api.switchIdentity({
      accountId: 'b',
      userId: 'bob',
      apiKey: 'bob-key',
      preserveProfile: true,
      rememberWorkbench: false,
    }),
  )
  expect(api.connection).toMatchObject({
    accountId: 'b',
    userId: 'bob',
    apiKey: 'bob-key',
  })
  mocks.path = '/home'
  view.rerender(tree())
  await settled('user')
  expect(api.connection).toMatchObject(base)
  mocks.path = '/admin/users'
  view.rerender(tree())
  await settled('root')
  expect(api.connection.accountId).toBe('b')
  view.unmount()
  mocks.path = '/home'
  render(tree())
  await settled('user')
  expect(api.connection).toMatchObject(base)
  expect(
    mocks.requests
      .filter((request) => !request.path.startsWith('/admin'))
      .some((request) => request.key === 'root'),
  ).toBe(false)
})
it('pins an Account Admin to its own management Account without replacing a different saved data user', async () => {
  const paired = {
    ...base,
    adminApiKey: 'admin-a',
    accountId: 'b',
    userId: 'bob',
    apiKey: 'bob-key',
  }
  seed([], paired)
  const view = render(tree())
  await settled('user')
  mocks.path = '/admin/users'
  view.rerender(tree())
  await settled('admin')
  expect(api.connection).toMatchObject({
    accountId: 'a',
    userId: 'manager',
    apiKey: 'admin-a',
  })
  mocks.path = '/home'
  view.rerender(tree())
  await settled('user')
  expect(api.connection).toMatchObject(paired)
})
it('leaves administration when a new connection only grants ordinary data access', async () => {
  seed([
    {
      id: 'user',
      name: 'Member',
      connection: {
        ...base,
        apiKey: 'bob-key',
        accountId: 'b',
        userId: 'bob',
        adminApiKey: '',
      },
    },
  ])
  mocks.path = '/admin/users'
  render(tree())
  await settled('root')
  act(() => api.activateProfile('user'))
  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith({ replace: true, to: '/home' }),
  )
})
it('leaves the data workbench for a Root-only connection without using Root for a data request', async () => {
  seed([
    {
      id: 'root',
      name: 'Root',
      connection: { ...base, apiKey: '', userId: '' },
    },
  ])
  render(tree())
  await settled('user')
  act(() => api.activateProfile('root'))
  await waitFor(() =>
    expect(mocks.navigate).toHaveBeenCalledWith({
      replace: true,
      to: '/admin',
    }),
  )
  expect(mocks.requests.some((request) => request.key === 'root')).toBe(false)
})

it.each(['root', 'admin-a'])(
  'attaches %s from a User workbench without probing it until administration and restores the User on return',
  async (key) => {
    const original = {
      ...base,
      adminApiKey: '',
      accountId: 'b',
      userId: 'bob',
      apiKey: 'bob-key',
    }
    seed([], original)
    const view = render(tree())
    await settled('user')
    act(() => api.saveConnection({ ...api.connection, adminApiKey: key }))
    await settled('user')
    expect(api.connection).toMatchObject({ ...original, adminApiKey: key })
    expect(
      mocks.requests
        .filter((request) => !request.path.startsWith('/admin'))
        .some((request) => request.key === key),
    ).toBe(false)
    mocks.path = '/admin/users'
    view.rerender(tree())
    await settled(key === 'root' ? 'root' : 'admin')
    if (key === 'admin-a') expect(api.connection.accountId).toBe('a')
    mocks.path = '/home'
    view.rerender(tree())
    await settled('user')
    expect(api.connection).toMatchObject({ ...original, adminApiKey: key })
  },
)

it('rejects a late health response for a deleted identity', async () => {
  await openAdmin()
  let release!: () => void
  mocks.gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const pending = api.switchIdentity(bob)
  await waitFor(() =>
    expect(mocks.requests.some((r) => r.key === 'bob-key')).toBe(true),
  )
  act(() => api.forgetDeletedUser(base, 'b', 'bob'))
  release()
  await expect(pending).rejects.toThrow()
  expect(api.connection.userId).toBe('alice')
  expect(catalog()).not.toContain('bob-key')
})

it('saves a newly verified identity after deletion without restoring the former key', async () => {
  await openAdmin()
  act(() => api.forgetDeletedUser(base, 'b', 'bob'))
  await act(() => api.switchIdentity(bob))
  expect(api.connection.userId).toBe('bob')
  expect(catalog()).toContain('bob-key')
})

it('drops an active data user when another tab posts a deletion marker', async () => {
  await openAdmin()
  revokeUser(base)
  const key = Object.keys(localStorage).find((k) =>
    k.startsWith('ov_deleted_user_'),
  )!
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key, newValue: localStorage.getItem(key) }),
    )
  })
  expect(api.connection).toMatchObject(cleared)
  expect(ovClient.getConnection().apiKey).toBe('')
})
