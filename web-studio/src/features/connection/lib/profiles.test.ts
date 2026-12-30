// @vitest-environment jsdom
import { forgetUser } from '#/features/connection/lib/forget-user'
import type { ConnectionProfile } from '#/features/connection/lib/profiles'
import {
  PROFILES_STORAGE_KEY,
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
it('keeps BytePlus profiles and re-detects ones saved as open source', () => {
  const baseUrl =
    'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking'
  const profile = (
    id: string,
    connection: Partial<ConnectionDraft>,
  ): ConnectionProfile => ({
    id,
    name: id,
    connection: { ...fallback, ...connection },
  })
  // Written directly: persisting normalizes, which would hide the read path.
  localStorage.setItem(
    PROFILES_STORAGE_KEY,
    JSON.stringify({
      activeId: 'proxy',
      profiles: [
        profile('proxy', {
          baseUrl: 'https://proxy.example/ov',
          serviceSelection: 'byteplus',
        }),
        profile('mislabelled', { baseUrl, serviceSelection: 'opensource' }),
      ],
    }),
  )
  const state = readConnectionProfiles(fallback)
  persistConnectionProfiles(state)
  expect(
    readConnectionProfiles(fallback).profiles.map((p) => [
      p.id,
      p.connection.serviceSelection,
    ]),
  ).toEqual([
    ['proxy', 'byteplus'],
    ['mislabelled', 'byteplus'],
  ])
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
    mergeConnectionProfiles(stored, incoming, []),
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

const alice = normalizeProfileConnection({
  ...fallback,
  baseUrl: 'https://studio.test/OV',
})
const bob = { ...alice, userId: 'bob', apiKey: 'old' }
const profile = { id: 'a', name: 'A', connection: alice }
it('removes only the matching service and account, including rotated and trusted identities', () => {
  const keep = [
    alice,
    { ...bob, accountId: 'other' },
    { ...bob, baseUrl: alice.baseUrl + '/other' },
    { ...bob, serviceSelection: 'volcengine' as const },
  ]
  const rotated = {
    ...bob,
    apiKey: 'rotated',
    baseUrl: 'https://STUDIO.test:443/OV/',
  }
  const trusted = { ...bob, apiKey: '' }
  const current = {
    activeId: 'a',
    profiles: [
      { ...profile, identities: [bob, rotated, ...keep] },
      { ...profile, id: 'b', connection: trusted, workbenchIdentity: bob },
      { ...profile, id: 'c', connection: keep[2], workbenchIdentity: bob },
    ],
  }
  const next = forgetUser(current, alice, rotated, bob)
  expect(next.active).toBe(alice)
  expect(next.fallback).toEqual({ ...rotated, userId: '', apiKey: '' })
  const saved = next.catalog.profiles
  expect(saved[0].identities).toEqual(keep)
  expect(saved[1].connection).toEqual({ ...trusted, userId: '' })
  expect(saved[1].workbenchIdentity).toBeUndefined()
  expect(saved[2]).toBe(current.profiles[2])
  expect(
    savedDataIdentities(saved, alice)
      .filter((i) => i.accountId === alice.accountId)
      .map((i) => i.userId),
  ).toEqual(['alice'])
  expect(forgetUser(next.catalog, alice, next.fallback, bob).catalog).toBe(
    next.catalog,
  )
})
it.each(['current', 'workbench', 'history', 'fallback'])(
  'clears a shared Admin key identified by %s',
  (source) => {
    const active = { ...alice, adminApiKey: bob.apiKey }
    const other = { ...active, baseUrl: active.baseUrl + '/other' }
    const owner = {
      ...profile,
      id: 'b',
      connection: source === 'current' ? bob : alice,
      workbenchIdentity: source === 'workbench' ? bob : undefined,
      identities: source === 'history' ? [bob] : [],
    }
    const current = {
      activeId: 'a',
      profiles: [
        { ...profile, connection: active },
        owner,
        { ...profile, id: 'c', connection: other },
      ],
    }
    const result = forgetUser(
      current,
      active,
      source === 'fallback' ? bob : active,
      bob,
    )
    expect(result.active).toEqual({ ...alice, adminApiKey: '' })
    expect(
      result.catalog.profiles.map((p) => p.connection.adminApiKey),
    ).toEqual(['', alice.adminApiKey, bob.apiKey])
    expect(result.fallback.adminApiKey).toBe(
      source === 'fallback' ? bob.adminApiKey : '',
    )
  },
)
