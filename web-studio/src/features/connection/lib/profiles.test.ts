// @vitest-environment jsdom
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
it('restores the enabled profile instead of overwriting it with startup defaults', () => {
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
})
it('recovers a missing active ID and ignores malformed records without losing the legacy key', () => {
  const value = readConnectionProfiles(fallback)
  persistConnectionProfiles({ ...value, activeId: 'missing' })
  expect(readConnectionProfiles(fallback).activeId).toBe('default')
  localStorage.setItem('ov_console_connection_profiles', '{ broken')
  expect(readConnectionProfiles(fallback).profiles[0].connection.apiKey).toBe(
    'legacy-key',
  )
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

it('keeps a profile another window saved while this window switches identity', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const first = { id: 'first', name: 'default/alice', connection: saved }
  const added = {
    id: 'added',
    name: 'team/bob',
    connection: { ...saved, userId: 'bob', apiKey: 'bob-key' },
  }
  const stored = JSON.stringify({
    activeId: 'added',
    profiles: [first, added],
  })
  const incoming = JSON.stringify({
    activeId: 'first',
    profiles: [first],
  })
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming))
  expect(merged.activeId).toBe('first')
  expect(merged.profiles.map((profile: { id: string }) => profile.id)).toEqual([
    'first',
    'added',
  ])
})

it('lets this window win for a profile both windows hold and drops duplicates', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const changed = { ...saved, userId: 'carol', apiKey: 'carol-key' }
  const stored = JSON.stringify({
    activeId: 'first',
    profiles: [
      { id: 'first', name: 'default/alice', connection: saved },
      { id: 'copy', name: 'team/carol', connection: changed },
    ],
  })
  const incoming = JSON.stringify({
    activeId: 'first',
    profiles: [{ id: 'first', name: 'team/carol', connection: changed }],
  })
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming))
  expect(merged.profiles).toEqual([
    { id: 'first', name: 'team/carol', connection: changed },
  ])
})

it('never saves back a profile another window deleted', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const first = { id: 'first', name: 'default/alice', connection: saved }
  const other = {
    id: 'other',
    name: 'team/bob',
    connection: { ...saved, userId: 'bob', apiKey: 'bob-key' },
  }
  const stored = JSON.stringify({
    activeId: 'first',
    profiles: [first],
    deletedIds: ['other'],
  })
  const incoming = JSON.stringify({
    activeId: 'other',
    profiles: [first, other],
  })
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming))
  expect(merged.profiles.map((profile: { id: string }) => profile.id)).toEqual([
    'first',
  ])
  expect(merged.deletedIds).toEqual(['other'])
  expect(readConnectionProfiles(fallback).deletedIds).toBeUndefined()
})

it('records a deletion so a window opened earlier cannot resurrect it', () => {
  const value = readConnectionProfiles(fallback)
  expect(removeConnectionProfile(value, value.activeId)).toBe(value)
  expect(removeConnectionProfile(value, 'other').deletedIds).toEqual(['other'])
})

it('keeps another window edit to a profile this window never touched', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const rotated = { ...saved, apiKey: 'rotated-key' }
  const bob = { ...saved, userId: 'bob', apiKey: 'bob-key' }
  const stored = JSON.stringify({
    activeId: 'second',
    profiles: [
      { id: 'first', name: 'default/alice', connection: rotated },
      { id: 'second', name: 'team/bob', connection: bob },
    ],
  })
  const incoming = JSON.stringify({
    activeId: 'second',
    profiles: [
      { id: 'first', name: 'default/alice', connection: saved },
      { id: 'second', name: 'team/bob', connection: bob },
    ],
  })
  // This window only switched profiles, so it edited nothing.
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming, []))
  expect(merged.profiles[0].connection.apiKey).toBe('rotated-key')
  expect(merged.activeId).toBe('second')
})

it('still lets a profile this window edited replace the stored one', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const renamed = { ...saved, apiKey: 'renamed-key' }
  const stored = JSON.stringify({
    activeId: 'first',
    profiles: [{ id: 'first', name: 'default/alice', connection: saved }],
  })
  const incoming = JSON.stringify({
    activeId: 'first',
    profiles: [{ id: 'first', name: 'renamed', connection: renamed }],
  })
  const merged = JSON.parse(
    mergeConnectionProfiles(stored, incoming, ['first']),
  )
  expect(merged.profiles).toEqual([
    { id: 'first', name: 'renamed', connection: renamed },
  ])
})

it('keeps stored credentials while saving the surface this window remembered', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const stored = JSON.stringify({
    activeId: 'first',
    profiles: [
      {
        id: 'first',
        name: 'default/alice',
        connection: { ...saved, apiKey: 'rotated-key' },
      },
    ],
  })
  const workbenchIdentity = {
    accountId: saved.accountId,
    userId: saved.userId,
    apiKey: 'workbench-key',
  }
  const incoming = JSON.stringify({
    activeId: 'first',
    profiles: [
      {
        id: 'first',
        name: 'default/alice',
        connection: saved,
        workbenchIdentity,
      },
    ],
  })
  // Switching to the management surface only remembers an identity; it must not
  // roll back the stored key or be dropped from the saved record.
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming, []))
  expect(merged.profiles[0].connection.apiKey).toBe('rotated-key')
  expect(merged.profiles[0].workbenchIdentity).toEqual(workbenchIdentity)
})

it('does not empty the catalogue when two windows delete each other profile', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const first = { id: 'first', name: 'default/alice', connection: saved }
  const second = {
    id: 'second',
    name: 'team/bob',
    connection: { ...saved, userId: 'bob', apiKey: 'bob-key' },
  }
  const stored = JSON.stringify({
    activeId: 'first',
    profiles: [first],
    deletedIds: ['second'],
  })
  const incoming = JSON.stringify({
    activeId: 'second',
    profiles: [second],
    deletedIds: ['first'],
  })
  // The two deletions cancel out: nothing is lost and no active id dangles.
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming, []))
  expect(merged.profiles.map((profile: { id: string }) => profile.id)).toEqual([
    'first',
    'second',
  ])
  expect(merged.activeId).toBe('second')
  expect(merged.deletedIds).toBeUndefined()
})

it('points activeId at a profile that survives the merge', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const first = { id: 'first', name: 'default/alice', connection: saved }
  const second = {
    id: 'second',
    name: 'team/bob',
    connection: { ...saved, userId: 'bob', apiKey: 'bob-key' },
  }
  const stored = JSON.stringify({
    activeId: 'first',
    profiles: [first],
    deletedIds: ['second'],
  })
  // This window still sits on the profile another window deleted.
  const incoming = JSON.stringify({
    activeId: 'second',
    profiles: [first, second],
  })
  const merged = JSON.parse(mergeConnectionProfiles(stored, incoming, []))
  expect(merged.profiles.map((profile: { id: string }) => profile.id)).toEqual([
    'first',
  ])
  expect(merged.activeId).toBe('first')
})

it('reports only the profiles this window changed', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const previous = {
    activeId: 'first',
    profiles: [
      { id: 'first', name: 'default/alice', connection: saved },
      {
        id: 'second',
        name: 'team/bob',
        connection: { ...saved, userId: 'bob' },
      },
    ],
  }
  expect(
    changedProfileIds(previous, { ...previous, activeId: 'second' }),
  ).toEqual([])
  expect(
    changedProfileIds(previous, {
      ...previous,
      profiles: [
        previous.profiles[0],
        { ...previous.profiles[1], connection: { ...saved, userId: 'carol' } },
        { id: 'third', name: 'new', connection: saved },
      ],
    }),
  ).toEqual(['second', 'third'])
})

it('saves this window snapshot unchanged when nothing else was stored', () => {
  const saved = { serviceSelection: 'opensource' as const, ...fallback }
  const incoming = JSON.stringify({
    activeId: 'first',
    profiles: [{ id: 'first', name: 'default/alice', connection: saved }],
  })
  expect(mergeConnectionProfiles(null, incoming)).toBe(incoming)
  expect(mergeConnectionProfiles('{ broken', incoming)).toBe(incoming)
  expect(mergeConnectionProfiles(incoming, 'not-json')).toBe('not-json')
})
