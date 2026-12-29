// @vitest-environment jsdom
import {
  AppConnectionProvider,
  useAppConnection,
} from '#/features/connection/hooks/use-app-connection'
import { OvClientError, ovClient } from '#/shared/api/ov-client/index'
import { savedDataIdentities } from '#/features/connection/lib/profiles'
import type { ConnectionProfiles } from '#/features/connection/lib/profiles'
import * as storage from '#/features/connection/lib/credential-storage'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  path: '/home',
  gate: undefined as Promise<void> | undefined,
  navigate: vi.fn(),
  reject: vi.fn(),
  requests: [] as { path: string; key?: string }[],
}))
vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => mocks.navigate,
  useRouterState: () => mocks.path,
}))
vi.mock('#/features/connection/lib/credential-storage', () => ({
  CREDENTIAL_SLOTS: ['ov_console_connection', 'ov_console_connection_profiles'],
  readCredentialStorage: (key: string) => localStorage.getItem(key),
  flushCredentialStorage: vi.fn(async () => {}),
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
    if (key === 'bob-key') await mocks.gate
    return {
      status: 'ok',
      version: 'test',
      auth_mode: 'api_key',
      ...(key === 'root'
        ? { role: 'root', account_id: 'default', user_id: 'default' }
        : key === 'admin-a' || key === 'admin-a-new'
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
  mocks.gate = undefined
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
const bob = { accountId: 'b', userId: 'bob', apiKey: 'bob-key' }
const cleared = { apiKey: '', userId: '', adminApiKey: 'root' }
const catalog = () => localStorage.getItem(profilesKey)
async function openAdmin() {
  seed()
  mocks.path = '/admin/users'
  const view = render(tree())
  await settled('root')
  return view
}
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
      finish({ ...base, ...bob })
    })
    expect(api.connection).toMatchObject(cleared)
    expect(ovClient.getConnection()).toMatchObject(cleared)
    expect(readFallback()).toMatchObject(cleared)
    mocks.path = '/home'
    view.rerender(tree())
    await waitFor(() => expect(api.serverMode).toBe('api_key'))
    expect(api.connection.userId).not.toBe('bob')
    expect(catalog()).not.toContain('bob-key')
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
it('removes a rejected key even when the saved identity has surrounding spaces', async () => {
  const padded = {
    ...selected,
    accountId: ' b ',
    userId: ' bob ',
    apiKey: ' old ',
  }
  await openProfiles([
    { ...profile, connection: padded, workbenchIdentity: padded },
  ])
  const candidates = () =>
    savedDataIdentities(api.profiles, api.connection).map((i) => i.apiKey)
  expect(candidates()).toContain(rejected.apiKey)
  await switchWith(unauthorized)
  expect(candidates()).not.toContain(rejected.apiKey)
  expect(readProfiles().profiles[1]).not.toHaveProperty('workbenchIdentity')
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
  await openProfiles([profile])
  const before = localStorage.getItem(profilesKey)
  await switchWith(error)
  expect(localStorage.getItem(profilesKey)).toBe(before)
})
it('does not overwrite a replacement saved while the rejected key was in use', async () => {
  const latest = await openProfiles([profile])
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

it.each([false, true])(
  'waits for cleanup and preserves the switch error (flush fails: %s)',
  async (fail) => {
    await openProfiles([profile])
    const order: unknown[] = []
    vi.mocked(storage.flushCredentialStorage).mockImplementationOnce(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 0))
        order.push('flushed')
        if (fail) throw new Error('quota')
      },
    )
    mocks.reject.mockRejectedValueOnce(unauthorized)
    await act(async () => {
      await api.switchIdentity(rejected).catch((error) => order.push(error))
    })
    expect(order).toEqual(['flushed', unauthorized])
    expect(api.profiles[1].connection.apiKey).toBe('')
  },
)

it('ignores a 401 that arrives after the switch was cancelled', async () => {
  await openProfiles([profile])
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
it.each([
  ['its rotated key', 'admin-a', 'admin-a-new', 'admin-a-new'],
  ['a rotated key beside a separate Root key', 'root', 'admin-a-new', 'root'],
  ['another user', 'admin-a', 'bob-key', 'admin-a'],
])(
  'keeps a working management credential when an Account Admin switches to %s',
  async (_, adminApiKey, apiKey, expected) => {
    const own = { ...base, userId: 'manager', apiKey: 'admin-a', adminApiKey }
    seed([], own)
    mocks.path = '/admin/users'
    render(tree())
    const role = adminApiKey === 'root' ? 'root' : 'admin'
    await settled(role)
    await act(() =>
      api.switchIdentity(apiKey === 'bob-key' ? bob : { ...own, apiKey }),
    )
    await settled(role)
    expect(api.connection.adminApiKey).toBe(expected)
    expect(readProfiles().profiles[0].connection.adminApiKey).toBe(expected)
  },
)
const blank = { ...base, userId: '', apiKey: '' }
const keyless = { id: 'second', name: 'Second', connection: blank }
const replacement = { ...base, apiKey: 'new' }
const old = { ...base, userId: 'bob', apiKey: 'old' }
const stale = {
  ...keyless,
  connection: old,
  workbenchIdentity: old,
  identities: [old],
}

async function openProfiles(
  extra: ConnectionProfiles['profiles'],
  history?: (typeof base)[],
) {
  seed(extra, base, history)
  render(tree())
  await settled('user')
  return readProfiles()
}

async function rename(index: number, latest: ConnectionProfiles) {
  localStorage.setItem(profilesKey, JSON.stringify(latest))
  localStorage.setItem(fallbackKey, JSON.stringify(replacement))
  await act(async () => {
    api.saveProfile({ ...api.profiles[index], name: 'Renamed' })
  })
  const target = latest.profiles.at(index)
  if (target) target.name = 'Renamed'
  expect(readProfiles()).toEqual(latest)
  expect(readFallback()).toEqual(replacement)
  expect(api.activeProfileId).toBe('main')
  expect(api.connection).toMatchObject(base)
  expect(api.profiles[index]).toEqual(target)
}

it.each(['duplicate', 'history', 'active', 'removed'])(
  'renames only the latest saved profile (%s)',
  async (scenario) => {
    const latest = await openProfiles(
      [{ ...keyless, id: 'first' }, keyless],
      [base],
    )
    const index = scenario === 'active' ? 0 : 2
    const target = latest.profiles[index]
    if (scenario === 'removed') {
      latest.profiles.pop()
      latest.deletedIds = [target.id]
    } else if (scenario === 'history') {
      const { adminApiKey: _, ...identity } = replacement
      target.identities = [identity]
      target.workbenchIdentity = replacement
    } else target.connection = replacement
    await rename(index, latest)
    if (scenario === 'removed') {
      act(() =>
        api.saveProfile({ ...keyless, id: 'third', connection: replacement }),
      )
      expect(readProfiles().profiles.map((p) => p.id)).not.toContain(target.id)
    }
  },
)

it.each([{ ...old, apiKey: 'new' }, blank])(
  'activates renamed profile with key "$apiKey"',
  async (connection) => {
    const latest = await openProfiles([stale])
    latest.activeId = keyless.id
    latest.profiles[1] = { ...keyless, connection }
    await rename(1, latest)
    act(() => api.activateProfile(keyless.id))
    expect(api.connection).toMatchObject(connection)
    expect(readFallback()).toMatchObject(connection)
    expect(readProfiles().profiles[1]).toEqual(api.profiles[1])
    expect(api.profiles[1].workbenchIdentity?.apiKey).not.toBe(old.apiKey)
  },
)

it.each(['failed', 'superseded'])('ignores a %s rename', async (reason) => {
  await openProfiles([keyless])
  const failed = reason === 'failed'
  if (failed)
    vi.mocked(storage.flushCredentialStorage).mockRejectedValueOnce(
      Error('quota'),
    )
  await act(async () => {
    api.saveProfile({ ...keyless, name: 'Renamed' })
    if (!failed) api.deleteProfile(keyless.id)
  })
  expect(api.profiles.slice(1)).toEqual(failed ? [keyless] : [])
})
it.each([null, '{', '{}', '{"profiles":[]}'])(
  'renames the fallback profile with catalogue %s',
  async (raw) => {
    localStorage.setItem(fallbackKey, JSON.stringify(base))
    render(tree())
    await settled('user')
    if (raw === null) localStorage.removeItem(profilesKey)
    else localStorage.setItem(profilesKey, raw)
    await act(async () => {
      api.saveProfile({ ...api.profiles[0], name: 'Renamed' })
    })
    expect(api.profiles[0].name).toBe('Renamed')
    expect(readProfiles().profiles[0]).toMatchObject({
      id: 'default',
      name: 'Renamed',
    })
  },
)
it('keeps an explicit deletion even with an empty catalogue', async () => {
  await openProfiles([keyless])
  await rename(1, { activeId: '', profiles: [], deletedIds: [keyless.id] })
})

it('allows deliberately clearing a configured key', async () => {
  await openProfiles([{ ...keyless, connection: { ...base, apiKey: 'old' } }])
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
  act(() => api.forgetDeletedUser({ ...base, ...bob }))
  release()
  await expect(pending).rejects.toThrow()
  expect(api.connection.userId).toBe('alice')
  expect(catalog()).not.toContain('bob-key')
})

it('saves a newly verified identity after deletion without restoring the former key', async () => {
  await openAdmin()
  act(() => api.forgetDeletedUser({ ...base, ...bob }))
  await act(() => api.switchIdentity(bob))
  expect(api.connection.userId).toBe('bob')
  expect(catalog()).toContain('bob-key')
})

it('persists removal of a workbench-only user without switching the active profile', async () => {
  const connection = { ...base, adminApiKey: 'other' }
  await openProfiles([{ ...keyless, connection, workbenchIdentity: bob }])
  act(() => api.forgetDeletedUser({ ...base, ...bob }))
  expect(api.connection).toMatchObject(base)
  expect(readProfiles().profiles[1].workbenchIdentity).toBeUndefined()
})

it.each([false, true])(
  'preserves identities saved in another window during deletion (active target: %s)',
  async (active) => {
    const target = { ...base, ...bob }
    const carol = { ...base, userId: 'carol', apiKey: 'carol-key' }
    const local = active ? target : base
    const other = active ? carol : target
    seed([], local, [target])
    mocks.path = '/admin/users'
    render(tree())
    await settled('root')
    seed([], other, [carol, target])
    localStorage.setItem(fallbackKey, JSON.stringify(other))
    vi.spyOn(storage, 'readCredentialStorage').mockReturnValueOnce(
      JSON.stringify(local),
    )
    act(() => api.forgetDeletedUser(target))
    vi.restoreAllMocks()
    expect.soft(readFallback()).toMatchObject(active ? carol : cleared)
    expect.soft(readProfiles().profiles[0]).toMatchObject({
      connection: active ? carol : cleared,
      identities: [{ apiKey: carol.apiKey }],
    })
    expect(catalog()).not.toContain(bob.apiKey)
  },
)
