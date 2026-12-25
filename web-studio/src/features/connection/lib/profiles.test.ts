// @vitest-environment jsdom
import { forgetUser } from '#/features/connection/lib/forget-user'
import {
  activateIdentityProfile,
  changedProfileIds,
  groupProfilesByService,
  isValidConnectionUrl,
  mergeConnectionProfiles,
  normalizeProfileConnection,
  persistConnectionProfiles,
  readConnectionProfiles,
  removeConnectionProfile,
  savedDataIdentities,
  updateActiveProfile,
} from '#/features/connection/lib/profiles'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { afterEach, expect, it, vi } from 'vitest'

const fallback: ConnectionDraft = {
  baseUrl: 'http://10.37.244.186:8020',
  apiKey: 'legacy-key',
  adminApiKey: 'root-key',
  accountId: 'default',
  userId: 'alice',
}
afterEach(() => localStorage.clear())
it('groups navigation by service address and provider regardless of credentials or identity', () => {
  const original = { id: 'first', name: 'Development', connection: fallback }
  const anotherUser = {
    id: 'second',
    name: 'other/bob',
    connection: {
      ...fallback,
      baseUrl: `${fallback.baseUrl}/`,
      accountId: 'other',
      userId: 'bob',
      apiKey: 'bob-key',
      adminApiKey: '',
    },
  }
  const anotherPath = {
    ...original,
    id: 'path',
    connection: { ...fallback, baseUrl: `${fallback.baseUrl}/another-service` },
  }
  const anotherProvider = {
    ...original,
    id: 'provider',
    connection: { ...fallback, serviceSelection: 'volcengine' as const },
  }
  const profiles = [original, anotherUser, anotherPath, anotherProvider]
  expect(groupProfilesByService(profiles)).toEqual([
    [original, anotherUser],
    [anotherPath],
    [anotherProvider],
  ])
  // Grouping never merges stored credentials or rewrites the saved profiles.
  expect(profiles).toHaveLength(4)
  expect(anotherUser.connection.adminApiKey).toBe('')
})
it('aligns saved and restored provider labels with official hosted authentication', () => {
  const hosted = {
    ...fallback,
    baseUrl: 'https://api.vikingdb.cn-beijing.volces.com/openviking',
    serviceSelection: 'opensource' as const,
  }
  expect(normalizeProfileConnection(hosted).serviceSelection).toBe('volcengine')
  const state = readConnectionProfiles(fallback)
  state.profiles[0].connection = hosted
  persistConnectionProfiles(state)
  expect(
    readConnectionProfiles(fallback).profiles[0].connection.serviceSelection,
  ).toBe('volcengine')
  expect(
    normalizeProfileConnection({ ...fallback, serviceSelection: 'volcengine' })
      .serviceSelection,
  ).toBe('volcengine')
})
it.each(['', 'not-url', 'file:///tmp/ov', 'https://name:secret@example.com'])(
  'rejects invalid or credential-bearing address %s',
  (value) => {
    expect(isValidConnectionUrl(value)).toBe(false)
  },
)
it.each([
  'http://10.0.0.1:1933',
  ' https://api.vikingdb.cn-beijing.volces.com/openviking/ ',
])('accepts service address %s', (value) => {
  expect(isValidConnectionUrl(value)).toBe(true)
})
it('migrates the legacy connection with credentials and an explicit service type', () => {
  const value = readConnectionProfiles(fallback)
  expect(value.profiles[0].connection).toEqual({
    ...fallback,
    serviceSelection: 'opensource',
  })
  expect(
    readConnectionProfiles({
      ...fallback,
      baseUrl: 'https://api.vikingdb.cn-beijing.volces.com/openviking',
    }).profiles[0].connection.serviceSelection,
  ).toBe('volcengine')
})
it('restores the enabled profile and merges multi-window profile changes without losing edits', () => {
  const value = readConnectionProfiles(fallback)
  value.profiles.push({
    id: 'cloud',
    name: 'Cloud',
    connection: {
      ...fallback,
      serviceSelection: 'volcengine',
      apiKey: 'cloud-key',
    },
  })
  value.activeId = 'cloud'
  persistConnectionProfiles(value)
  expect(readConnectionProfiles({ ...fallback, apiKey: 'env-key' })).toEqual(
    value,
  )
  const changed = updateActiveProfile(value, {
    ...value.profiles[1].connection,
    userId: 'resolved-user',
  })
  expect(changed.profiles[0]).toEqual(value.profiles[0])
  expect(changed.profiles[1].connection.userId).toBe('resolved-user')

  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const first = { id: 'first', name: 'default/alice', connection: saved }
  const added = {
    id: 'added',
    name: 'team/bob',
    connection: { ...saved, userId: 'bob', apiKey: 'bob-key' },
  }
  const workbenchIdentity = {
    accountId: saved.accountId,
    userId: saved.userId,
    apiKey: 'workbench-key',
  }
  expect(
    changedProfileIds(
      { activeId: 'first', profiles: [first, added] },
      { activeId: 'added', profiles: [first, added] },
    ),
  ).toEqual([])
  expect(
    changedProfileIds(
      { activeId: 'first', profiles: [first] },
      {
        activeId: 'first',
        profiles: [
          { ...first, connection: { ...saved, apiKey: 'edited-key' } },
          added,
        ],
      },
    ),
  ).toEqual(['first', 'added'])

  // Untouched profile keeps another window's rotated key + keeps new peer profile + keeps remembered surface.
  const stored = JSON.stringify({
    activeId: 'added',
    profiles: [
      { ...first, connection: { ...saved, apiKey: 'rotated-key' } },
      added,
    ],
  })
  const incoming = JSON.stringify({
    activeId: 'first',
    profiles: [{ ...first, workbenchIdentity }],
  })
  const mergedUntouched = JSON.parse(
    mergeConnectionProfiles(stored, incoming, [], new Map([[first.id, first]])),
  )
  expect(mergedUntouched.activeId).toBe('first')
  expect(mergedUntouched.profiles.map((p: { id: string }) => p.id)).toEqual([
    'first',
    'added',
  ])
  expect(mergedUntouched.profiles[0].connection.apiKey).toBe('rotated-key')
  expect(mergedUntouched.profiles[0].workbenchIdentity).toEqual(
    workbenchIdentity,
  )

  // Edited profile replaces stored value and deduplicates identical credentials.
  const carol = { ...saved, userId: 'carol', apiKey: 'carol-key' }
  const mergedEdited = JSON.parse(
    mergeConnectionProfiles(
      JSON.stringify({
        activeId: 'first',
        profiles: [
          first,
          { id: 'copy', name: 'team/carol', connection: carol },
        ],
      }),
      JSON.stringify({
        activeId: 'first',
        profiles: [{ id: 'first', name: 'team/carol', connection: carol }],
      }),
      ['first'],
    ),
  )
  expect(mergedEdited.profiles).toEqual([
    { id: 'first', name: 'team/carol', connection: carol },
  ])
  expect(mergeConnectionProfiles(null, incoming)).toBe(incoming)
  expect(mergeConnectionProfiles('{ broken', incoming)).toBe(incoming)
  expect(mergeConnectionProfiles(incoming, 'not-json')).toBe('not-json')
})
it('recovers missing or deleted active IDs, guards mutual deletions, and ignores malformed records', () => {
  const value = readConnectionProfiles(fallback)
  persistConnectionProfiles({ ...value, activeId: 'missing' })
  expect(readConnectionProfiles(fallback).activeId).toBe('default')
  localStorage.setItem('ov_console_connection_profiles', '{ broken')
  expect(readConnectionProfiles(fallback).profiles[0].connection.apiKey).toBe(
    'legacy-key',
  )

  expect(removeConnectionProfile(value, value.activeId)).toBe(value)
  expect(removeConnectionProfile(value, 'other').deletedIds).toEqual(['other'])

  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const first = { id: 'first', name: 'default/alice', connection: saved }
  const second = {
    id: 'second',
    name: 'team/bob',
    connection: { ...saved, userId: 'bob', apiKey: 'bob-key' },
  }
  // Never resurrect a profile deleted by another window, and move activeId to a surviving profile.
  const mergedDeleted = JSON.parse(
    mergeConnectionProfiles(
      JSON.stringify({
        activeId: 'first',
        profiles: [first],
        deletedIds: ['second'],
      }),
      JSON.stringify({
        activeId: 'second',
        profiles: [first, second],
      }),
      [],
    ),
  )
  expect(mergedDeleted.profiles.map((p: { id: string }) => p.id)).toEqual([
    'first',
  ])
  expect(mergedDeleted.activeId).toBe('first')
  expect(mergedDeleted.deletedIds).toEqual(['second'])

  // Concurrent mutual deletion cancels out so the catalogue never empties.
  const mergedMutual = JSON.parse(
    mergeConnectionProfiles(
      JSON.stringify({
        activeId: 'first',
        profiles: [first],
        deletedIds: ['second'],
      }),
      JSON.stringify({
        activeId: 'second',
        profiles: [second],
        deletedIds: ['first'],
      }),
      [],
    ),
  )
  expect(mergedMutual.profiles.map((p: { id: string }) => p.id)).toEqual([
    'first',
    'second',
  ])
  expect(mergedMutual.activeId).toBe('second')
  expect(mergedMutual.deletedIds).toBeUndefined()
})

it('preserves identities on one endpoint and reuses an exact saved identity', () => {
  const initial = readConnectionProfiles(fallback)
  const next = { ...fallback, userId: 'bob', apiKey: 'bob-key' }
  const switched = activateIdentityProfile(initial, next)
  expect(switched.profiles).toHaveLength(2)
  expect(switched.profiles[0]).toEqual(initial.profiles[0])
  expect(switched.activeId).not.toBe(initial.activeId)
  const restored = activateIdentityProfile(switched, fallback)
  expect(restored.activeId).toBe(initial.activeId)
  expect(restored.profiles).toHaveLength(2)
  const otherCredential = activateIdentityProfile(switched, {
    ...next,
    apiKey: 'other-key',
  })
  expect(otherCredential.profiles).toHaveLength(3)
})

it('retains configured User keys across scope changes without adding connection configurations', () => {
  const initial = readConnectionProfiles(fallback)
  const bob = { ...fallback, userId: 'bob', apiKey: 'bob-key' }
  const updated = updateActiveProfile(initial, bob, true)
  expect(updated.activeId).toBe(initial.activeId)
  expect(updated.profiles).toHaveLength(1)
  persistConnectionProfiles(updated)
  const restored = readConnectionProfiles(bob)
  expect(
    savedDataIdentities(restored.profiles, bob).map((entry) => entry.userId),
  ).toEqual(['bob', fallback.userId])
})
it('isolates remembered User keys by service and excludes Root-only or keyless identities', () => {
  const initial = readConnectionProfiles(fallback)
  const updated = updateActiveProfile(
    initial,
    {
      ...fallback,
      baseUrl: 'http://other.test',
      userId: 'bob',
      apiKey: 'bob-key',
    },
    true,
  )
  expect(
    savedDataIdentities(updated.profiles, fallback).map(
      (entry) => entry.userId,
    ),
  ).toEqual([fallback.userId])
  const rootOnly = { ...fallback, apiKey: '', adminApiKey: 'root-key' }
  expect(
    savedDataIdentities(
      [{ id: 'root', name: 'Root', connection: rootOnly }],
      rootOnly,
    ),
  ).toEqual([])
})

it('does not retain a replaced or cleared configured key as a selectable history entry', () => {
  const initial = readConnectionProfiles(fallback)
  const bob = { ...fallback, userId: 'bob', apiKey: 'bob-key' }
  const switched = updateActiveProfile(
    updateActiveProfile(initial, bob, true),
    fallback,
    true,
  )
  const cleared = updateActiveProfile(switched, { ...fallback, apiKey: '' })
  expect(
    savedDataIdentities(cleared.profiles, { ...fallback, apiKey: '' }).some(
      (entry) => entry.apiKey === fallback.apiKey,
    ),
  ).toBe(false)
})

// Persistence is tested separately with real Web Crypto in credential-storage.test.ts.
vi.mock('#/features/connection/lib/credential-storage', () => ({
  readCredentialStorage: (key: string) => localStorage.getItem(key),
  writeCredentialStorage: (key: string, value: string) =>
    localStorage.setItem(key, value),
  flushCredentialStorage: async () => {},
}))

it('forgets all keys for the deleted user only within the affected account and service', () => {
  const bob = { ...fallback, userId: 'bob', apiKey: 'old-key' }
  const rotated = { ...bob, baseUrl: bob.baseUrl + '/', apiKey: 'new-key' }
  const otherAccount = { ...bob, accountId: 'another' }
  const otherServer = { ...bob, baseUrl: bob.baseUrl + '/another' }
  const otherProvider = { ...bob, serviceSelection: 'volcengine' as const }
  const keep = [fallback, otherAccount, otherServer, otherProvider]
  const active = {
    id: 'a',
    name: 'Active',
    connection: fallback,
    identities: [bob, ...keep, rotated],
  }
  const inactive = {
    id: 'b',
    name: 'Second',
    connection: bob,
    workbenchIdentity: bob,
  }
  const other = {
    id: 'c',
    name: 'Other',
    connection: otherServer,
    workbenchIdentity: bob,
    identities: [bob],
  }
  const original = { activeId: 'a', profiles: [active, inactive, other] }
  const next = forgetUser(original, fallback, 'default', 'bob')
  expect(next.profiles[0]).toEqual({ ...active, identities: keep })
  expect(next.profiles[1]).toEqual({
    ...inactive,
    connection: { ...bob, apiKey: '', userId: '' },
    workbenchIdentity: undefined,
  })
  expect(next.profiles[2]).toEqual({ ...other, identities: [] })
  expect(
    savedDataIdentities(next.profiles, fallback)
      .filter((i) => i.accountId === 'default')
      .map((i) => i.userId),
  ).toEqual(['alice'])
  expect(forgetUser(next, fallback, 'default', 'bob')).toBe(next)
  expect(active.identities).toContain(bob)
})
it('persists removal even when only the remembered workbench identity matched', () => {
  const active = {
    id: 'a',
    name: 'Active',
    connection: normalizeProfileConnection(fallback),
    workbenchIdentity: { ...fallback, userId: 'bob' },
  }
  const original = { activeId: 'a', profiles: [active] }
  const next = forgetUser(original, fallback, 'default', 'bob')
  const merged = mergeConnectionProfiles(
    JSON.stringify(original),
    JSON.stringify(next),
    changedProfileIds(original, next),
    new Map([[active.id, active]]),
  )
  expect(JSON.parse(merged).profiles[0].workbenchIdentity).toBeUndefined()
})

it('keeps both profile IDs after removing rotated keys and reloading twice', () => {
  const profiles = ['first', 'second'].map((id) => ({
    id,
    name: id,
    connection: normalizeProfileConnection({
      ...fallback,
      userId: 'bob',
      apiKey: id,
    }),
  }))
  const original = { activeId: 'second', profiles }
  const next = forgetUser(original, fallback, 'default', 'bob')
  const stored = mergeConnectionProfiles(
    JSON.stringify(original),
    JSON.stringify(next),
    changedProfileIds(original, next),
  )
  for (const raw of [stored, mergeConnectionProfiles(stored, stored, [])]) {
    localStorage.setItem('ov_console_connection_profiles', raw)
    const reloaded = readConnectionProfiles(fallback)
    expect(reloaded).toEqual(next)
    expect(
      savedDataIdentities(reloaded.profiles, fallback).map((i) => i.userId),
    ).toEqual(['alice'])
  }
})

it('preserves a newer workbench selection during a local rename', () => {
  const connection = normalizeProfileConnection(fallback)
  const identity = { accountId: 'default', userId: 'bob', apiKey: 'old' }
  const profile = {
    id: 'p',
    name: 'P',
    connection,
    workbenchIdentity: identity,
  }
  const original = { activeId: 'p', profiles: [profile] }
  const renamed = {
    activeId: 'p',
    profiles: [
      { ...profile, name: 'renamed', workbenchIdentity: { ...identity } },
    ],
  }
  const latest = {
    ...profile,
    connection: { ...connection, apiKey: 'new-key' },
    workbenchIdentity: { ...identity, apiKey: 'rotated' },
  }
  const merged = mergeConnectionProfiles(
    JSON.stringify({ ...original, profiles: [latest] }),
    JSON.stringify(renamed),
    changedProfileIds(original, renamed),
    new Map([[profile.id, profile]]),
  )
  expect(JSON.parse(merged).profiles).toEqual([{ ...latest, name: 'renamed' }])
})

it('does not transfer an explicit selection to a service changed in another window', () => {
  const connection = normalizeProfileConnection(fallback)
  const profile = { id: 'p', name: 'P', connection }
  const selection = { accountId: 'default', userId: 'bob', apiKey: 'bob-key' }
  const latest = {
    ...profile,
    connection: { ...connection, baseUrl: 'https://other.test' },
    workbenchIdentity: { ...selection, apiKey: 'other-key' },
  }
  const merged = mergeConnectionProfiles(
    JSON.stringify({ activeId: 'p', profiles: [latest] }),
    JSON.stringify({
      activeId: 'p',
      profiles: [{ ...profile, workbenchIdentity: selection }],
    }),
    [],
    new Map([[profile.id, profile]]),
  )
  expect(JSON.parse(merged).profiles).toEqual([latest])
})

it('drops removed credentials when a stale window edits the profile and remembers another identity', () => {
  const connection = normalizeProfileConnection(fallback)
  const bob = { ...connection, userId: 'bob', apiKey: 'old-bob' }
  const carol = { ...connection, userId: 'carol', apiKey: 'new-carol' }
  const original = { id: 'p', name: 'P', connection, identities: [bob] }
  const latest = { ...original, identities: [] }
  const edited = {
    ...original,
    connection: bob,
    workbenchIdentity: bob,
    identities: [bob, carol, { ...bob, apiKey: 'reissued' }],
  }
  const merged = mergeConnectionProfiles(
    JSON.stringify({ activeId: 'p', profiles: [latest] }),
    JSON.stringify({ activeId: 'p', profiles: [edited] }),
    ['p'],
    new Map([['p', original]]),
  )
  const [saved] = JSON.parse(merged).profiles
  expect(saved.connection.apiKey).toBe('')
  expect(saved.workbenchIdentity).toBeUndefined()
  expect(saved.identities.map((i: { apiKey: string }) => i.apiKey)).toEqual([
    'new-carol',
    'reissued',
  ])
})

it('clears a keyless trusted user on profile activation and reload', () => {
  const connection = normalizeProfileConnection({
    ...fallback,
    userId: 'bob',
    apiKey: '',
  })
  const profile = {
    id: 'p',
    name: 'P',
    connection,
    workbenchIdentity: connection,
  }
  const next = forgetUser(
    { activeId: 'p', profiles: [profile] },
    fallback,
    'default',
    'bob',
  )
  localStorage.setItem('ov_console_connection_profiles', JSON.stringify(next))
  for (const state of [next, readConnectionProfiles(fallback)]) {
    expect(state.profiles[0].connection).toEqual({ ...connection, userId: '' })
    expect(state.profiles[0].workbenchIdentity).toBeUndefined()
  }
})

it('preserves a concurrent data key rotation during an admin key edit', () => {
  const connection = normalizeProfileConnection(fallback)
  const profile = { id: 'p', name: 'P', connection }
  const latest = {
    ...profile,
    connection: { ...connection, apiKey: 'rotated' },
  }
  const edit = {
    ...profile,
    connection: { ...connection, adminApiKey: 'new-admin' },
  }
  const merged = mergeConnectionProfiles(
    JSON.stringify({ activeId: 'p', profiles: [latest] }),
    JSON.stringify({ activeId: 'p', profiles: [edit] }),
    ['p'],
    new Map([['p', profile]]),
  )
  expect(JSON.parse(merged).profiles[0].connection).toEqual({
    ...latest.connection,
    adminApiKey: 'new-admin',
  })
})

it('keeps a workbench switch across equivalent service URLs', () => {
  const connection = normalizeProfileConnection(fallback)
  const profile = { id: 'p', name: 'P', connection }
  const latest = {
    ...profile,
    connection: { ...connection, baseUrl: connection.baseUrl + '/' },
  }
  const selection = { accountId: 'default', userId: 'bob', apiKey: 'bob-key' }
  const merged = mergeConnectionProfiles(
    JSON.stringify({ activeId: 'p', profiles: [latest] }),
    JSON.stringify({
      activeId: 'p',
      profiles: [{ ...profile, workbenchIdentity: selection }],
    }),
    [],
    new Map([['p', profile]]),
  )
  expect(JSON.parse(merged).profiles[0].workbenchIdentity).toEqual(selection)
})
