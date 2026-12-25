// @vitest-environment jsdom
import {
  AppConnectionProvider,
  useAppConnection,
} from '#/features/connection/hooks/use-app-connection'
import { OvClientError } from '#/shared/api/ov-client/index'
import { savedDataIdentities } from '#/features/connection/lib/profiles'
import type { ConnectionProfiles } from '#/features/connection/lib/profiles'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  path: '/home',
  navigate: vi.fn(),
  reject: vi.fn(),
  requests: [] as { path: string; key?: string }[],
}))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useRouterState: () => mocks.path,
}))
vi.mock('#/features/connection/lib/credential-storage', () => ({
  readCredentialStorage: (key: string) => localStorage.getItem(key),
  flushCredentialStorage: async () => {},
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
    if (key === 'old') await mocks.reject()
    mocks.requests.push({ path: mocks.path, key })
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
  mocks.reject.mockReset()
  mocks.requests = []
  localStorage.clear()
})
afterEach(() => {
  cleanup()
  client.clear()
  localStorage.clear()
})
const profilesKey = 'ov_console_connection_profiles'
const fallbackKey = 'ov_console_connection'
const readProfiles = (): ConnectionProfiles =>
  JSON.parse(localStorage.getItem(profilesKey)!)
const readFallback = () => JSON.parse(localStorage.getItem(fallbackKey)!)
function seed(
  extra: ConnectionProfiles['profiles'] = [],
  connection = base,
  identities?: (typeof base)[],
) {
  localStorage.setItem(
    profilesKey,
    JSON.stringify({
      activeId: 'main',
      profiles: [{ id: 'main', name: 'OV', connection, identities }, ...extra],
    }),
  )
}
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

const rejected = { ...base, accountId: 'b', userId: 'bob', apiKey: 'old' }
const spare = { ...rejected, apiKey: 'bob-key' }
const selected = { ...rejected, baseUrl: base.baseUrl + '/' }
const profile = {
  id: 'second',
  name: 'Saved',
  connection: selected,
  workbenchIdentity: rejected,
}
const unauthorized = new OvClientError({
  statusCode: 401,
  code: 'UNAUTHENTICATED',
  message: 'invalid key',
})
async function switchWith(error: Error) {
  mocks.reject.mockRejectedValueOnce(error)
  await act(async () => {
    await expect(api.switchIdentity(rejected)).rejects.toBe(error)
  })
}
it('evicts only the rejected saved User key, including the workbench selection, and can switch to its replacement', async () => {
  const keep = [
    spare,
    { ...rejected, accountId: 'other' },
    { ...rejected, userId: 'other' },
    { ...rejected, baseUrl: base.baseUrl + '/other' },
    { ...rejected, serviceSelection: 'volcengine' as const },
  ]
  seed([{ ...profile, identities: [rejected, ...keep] }])
  const view = render(tree())
  await settled('user')
  await switchWith(unauthorized)
  expect(api.connection).toMatchObject(base)
  const saved = api.profiles.find((p) => p.id === profile.id)!
  expect(saved.connection).toMatchObject({
    apiKey: '',
    adminApiKey: base.adminApiKey,
  })
  expect(saved.workbenchIdentity).toBeUndefined()
  expect(saved.identities?.map((i) => i.apiKey)).toEqual(
    keep.map((i) => i.apiKey),
  )
  expect(readProfiles().profiles[1]).toEqual(saved)
  view.unmount()
  render(tree())
  await settled('user')
  const keys = savedDataIdentities(api.profiles, api.connection).filter(
    (i) => i.userId === rejected.userId && i.accountId === rejected.accountId,
  )
  expect(keys.map((i) => i.apiKey)).toEqual([spare.apiKey])
  await act(() => api.switchIdentity(spare))
  expect(api.connection.apiKey).toBe(spare.apiKey)
})
it('keeps a replacement after a 401 makes two saved profiles identical on reload', async () => {
  seed([
    { id: 'blank', name: 'Blank', connection: { ...selected, apiKey: '' } },
    { ...profile, identities: [spare] },
  ])
  const view = render(tree())
  await settled('user')
  await switchWith(unauthorized)
  view.unmount()
  render(tree())
  await settled('user')
  expect(readProfiles().profiles).toMatchObject([
    { id: 'main' },
    { id: 'blank' },
    { id: profile.id, identities: [{ apiKey: spare.apiKey }] },
  ])
})
it.each([
  new Error('offline'),
  new OvClientError({
    statusCode: 403,
    code: 'FORBIDDEN',
    message: 'forbidden',
  }),
])('preserves saved keys on %s', async (error) => {
  seed([profile])
  render(tree())
  await settled('user')
  const before = localStorage.getItem(profilesKey)
  await switchWith(error)
  expect(localStorage.getItem(profilesKey)).toBe(before)
})
it('does not overwrite a replacement saved while the rejected key was in use', async () => {
  seed([profile])
  render(tree())
  await settled('user')
  const latest = readProfiles()
  latest.profiles[1] = {
    ...profile,
    connection: spare,
    workbenchIdentity: spare,
  }
  localStorage.setItem(profilesKey, JSON.stringify(latest))
  await switchWith(unauthorized)
  expect(api.profiles[1].connection.apiKey).toBe('')
  expect(readProfiles().profiles[1].connection.apiKey).toBe(spare.apiKey)
})

it('ignores a 401 that arrives after the switch was cancelled', async () => {
  seed([profile])
  render(tree())
  await settled('user')
  const before = localStorage.getItem(profilesKey)
  const controller = new AbortController()
  mocks.reject.mockImplementationOnce(() => {
    controller.abort()
    throw unauthorized
  })
  await expect(
    api.switchIdentity({ ...rejected, signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(localStorage.getItem(profilesKey)).toBe(before)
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
const blank = { ...base, userId: '', apiKey: '' }
const keyless = { id: 'second', name: 'Second', connection: blank }

it.each(['duplicate', 'history', 'active', 'removed'])(
  'renames only the latest saved profile (%s)',
  async (scenario) => {
    seed([{ ...keyless, id: 'first' }, keyless], base, [base])
    render(tree())
    await settled('user')
    const index = scenario === 'active' ? 0 : 2
    const latest = readProfiles()
    const replacement = { ...base, apiKey: 'new' }
    const target = latest.profiles[index]
    if (scenario === 'removed') {
      latest.profiles.pop()
      latest.deletedIds = [target.id]
    } else if (scenario === 'history') {
      target.identities = [replacement]
      target.workbenchIdentity = replacement
    } else target.connection = replacement
    localStorage.setItem(profilesKey, JSON.stringify(latest))
    localStorage.setItem(fallbackKey, JSON.stringify(replacement))
    await act(async () => {
      api.saveProfile({ ...api.profiles[index], name: 'Renamed' })
    })
    target.name = 'Renamed'
    expect(readProfiles()).toEqual(latest)
    expect(readFallback()).toEqual(replacement)
    if (scenario === 'removed') {
      expect(api.profiles.map((p) => p.id)).not.toContain(target.id)
      act(() =>
        api.saveProfile({ ...keyless, id: 'third', connection: replacement }),
      )
      expect(readProfiles().profiles.map((p) => p.id)).not.toContain(target.id)
    } else expect(api.profiles[index].name).toBe('Renamed')
  },
)
it('persists the default name before the first catalogue write', async () => {
  localStorage.setItem(fallbackKey, JSON.stringify(base))
  render(tree())
  await settled('user')
  localStorage.removeItem(profilesKey)
  await act(async () => {
    api.saveProfile({ ...api.profiles[0], name: 'Renamed' })
  })
  expect(readProfiles().profiles[0]).toMatchObject({
    id: 'default',
    name: 'Renamed',
  })
})
it('allows deliberately clearing a configured key', async () => {
  seed([{ ...keyless, connection: { ...base, apiKey: 'old' } }])
  render(tree())
  await settled('user')
  act(() =>
    api.saveProfile({ ...keyless, connection: { ...base, apiKey: '' } }),
  )
  expect(readProfiles().profiles[1].connection.apiKey).toBe('')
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
