import { revokeUser } from '#/features/connection/lib/forget-user'
import {
  CREDENTIAL_SLOTS,
  CredentialStorage,
} from '#/features/connection/lib/credential-storage'
import * as credentials from '#/features/connection/lib/credential-storage'
import {
  forgetSavedUser,
  persistConnectionProfiles,
  mergeConnectionProfiles,
} from '#/features/connection/lib/profiles'
import { restoreSurface } from '#/features/connection/lib/surface-context'
import { afterEach, describe, expect, it, vi } from 'vitest'

const [connectionSlot, profilesSlot] = CREDENTIAL_SLOTS
function memoryStorage() {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}
async function fixture() {
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  const disk = memoryStorage()
  const getKey = vi.fn(async (_create: boolean) => key)
  return { key, disk, getKey, open: () => new CredentialStorage(disk, getKey) }
}

describe('automatic credential encryption', () => {
  it('migrates Root and multiple User keys, then restores them after a fresh startup without a password', async () => {
    const f = await fixture()
    const profiles = JSON.stringify({
      profiles: [
        {
          connection: { adminApiKey: 'root-secret', apiKey: 'alice-secret' },
          identities: [{ apiKey: 'bob-secret' }],
        },
      ],
    })
    f.disk.setItem(profilesSlot, profiles)
    f.disk.setItem(connectionSlot, 'alice-secret')
    const first = f.open()
    await first.initialize()
    for (const value of f.disk.data.values()) {
      expect(value).not.toContain('secret')
      expect(JSON.parse(value).format).toBe('ov-credentials-aes-gcm-v1')
    }
    const second = f.open()
    await second.initialize()
    expect(second.read(profilesSlot)).toBe(profiles)
    expect(second.read(connectionSlot)).toBe('alice-secret')
    expect(f.getKey.mock.calls[1][0]).toBe(false)
    expect(f.key.extractable).toBe(false)
    await expect(crypto.subtle.exportKey('raw', f.key)).rejects.toThrow()
  })
  it('uses different IVs and persists the newest rapid identity switch', async () => {
    const f = await fixture()
    const store = f.open()
    await store.initialize()
    store.write(connectionSlot, 'same')
    await store.flush()
    const first = f.disk.getItem(connectionSlot)
    store.write(connectionSlot, 'same')
    await store.flush()
    expect(f.disk.getItem(connectionSlot)).not.toBe(first)
    store.write(connectionSlot, 'alice')
    store.write(connectionSlot, 'bob')
    await store.flush()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(reloaded.read(connectionSlot)).toBe('bob')
  })
  it('rejects tampering or swapping records between slots without clearing existing ciphertext', async () => {
    const f = await fixture()
    const store = f.open()
    await store.initialize()
    store.write(connectionSlot, 'secret')
    await store.flush()
    const original = f.disk.getItem(connectionSlot)!
    f.disk.setItem(profilesSlot, original)
    await expect(f.open().initialize()).rejects.toThrow()
    expect(f.disk.getItem(connectionSlot)).toBe(original)
  })
  it('keeps ciphertext when the encryption key is lost and never generates a replacement', async () => {
    const f = await fixture()
    const store = f.open()
    await store.initialize()
    store.write(connectionSlot, 'secret')
    await store.flush()
    const before = f.disk.getItem(connectionSlot)
    const getKey = vi.fn(async (_create: boolean): Promise<CryptoKey> => {
      throw new Error('lost')
    })
    await expect(
      new CredentialStorage(f.disk, getKey).initialize(),
    ).rejects.toThrow('lost')
    expect(getKey).toHaveBeenCalledWith(false)
    expect(f.disk.getItem(connectionSlot)).toBe(before)
  })
  it('reports storage failure, does not write plaintext, and retries without hiding a failed slot', async () => {
    const f = await fixture()
    const onError = vi.fn()
    let fail = true
    const disk = {
      ...f.disk,
      setItem: (slot: string, value: string) => {
        if (slot === profilesSlot && fail) throw new Error('quota')
        f.disk.setItem(slot, value)
      },
    }
    const store = new CredentialStorage(disk, f.getKey, onError)
    await store.initialize()
    store.write(profilesSlot, 'user-secret')
    store.write(connectionSlot, 'root-secret')
    await expect(store.flush()).rejects.toThrow('quota')
    expect(onError).toHaveBeenCalledOnce()
    expect(f.disk.getItem(profilesSlot)).toBeNull()
    expect(f.disk.getItem(connectionSlot)).not.toContain('root-secret')
    fail = false
    store.write(profilesSlot, 'user-secret')
    await store.flush()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(reloaded.read(profilesSlot)).toBe('user-secret')
  })
  it('merges multi-window saves without overwriting another window edit, and keeps plain writes unmerged', async () => {
    const f = await fixture()
    const connection = {
      serviceSelection: 'opensource',
      baseUrl: 'http://studio.test',
      accountId: 'default',
      userId: 'alice',
      apiKey: 'old-key',
      adminApiKey: '',
    }
    const first = { id: 'first', name: 'default/alice', connection }
    const second = {
      id: 'second',
      name: 'team/bob',
      connection: { ...connection, userId: 'bob', apiKey: 'bob-key' },
    }
    const record = (activeId: string, profiles: unknown[]) =>
      JSON.stringify({ activeId, profiles })
    const merge =
      (changed: string[]) => (stored: string | null, incoming: string) =>
        mergeConnectionProfiles(stored, incoming, changed)
    f.disk.setItem(profilesSlot, record('first', [first, second]))
    const windowA = f.open()
    const windowB = f.open()
    await windowA.initialize()
    await windowB.initialize()
    windowA.write(
      profilesSlot,
      record('first', [
        { ...first, connection: { ...connection, apiKey: 'rotated-key' } },
        second,
      ]),
      merge(['first']),
    )
    await windowA.flush()
    // Window B still holds the old first profile; it only switched to second.
    windowB.write(profilesSlot, record('second', [first, second]), merge([]))
    await windowB.flush()
    const merged = f.open()
    await merged.initialize()
    const stored = JSON.parse(merged.read(profilesSlot)!)
    expect(stored.profiles[0].connection.apiKey).toBe('rotated-key')
    expect(stored.activeId).toBe('second')
    // A plain write without a merger must not reuse the previous write's merger.
    windowB.write(profilesSlot, 'second-window-key')
    await windowB.flush()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(reloaded.read(profilesSlot)).toBe('second-window-key')
  })
  it('remerges simultaneous writes when both windows read the same record', async () => {
    const f = await fixture()
    const first = f.open()
    const second = f.open()
    await Promise.all([first.initialize(), second.initialize()])
    const append = (stored: string | null, incoming: string) =>
      stored ? `${stored},${incoming}` : incoming
    first.write(profilesSlot, 'alice', append)
    second.write(profilesSlot, 'bob', append)
    await Promise.all([first.flush(), second.flush()])
    const reloaded = f.open()
    await reloaded.initialize()
    expect(reloaded.read(profilesSlot)?.split(',').sort()).toEqual([
      'alice',
      'bob',
    ])
  })
  it('reports recovery only after every failed slot has been saved', async () => {
    const f = await fixture()
    const recovered = vi.fn()
    let failing = true
    const disk = {
      ...f.disk,
      setItem: (slot: string, value: string) => {
        if (failing && slot === profilesSlot) throw new Error('quota')
        f.disk.setItem(slot, value)
      },
    }
    const store = new CredentialStorage(disk, f.getKey, vi.fn(), recovered)
    await store.initialize()
    store.write(profilesSlot, 'new-key')
    store.write(connectionSlot, 'connection')
    await expect(store.flush()).rejects.toThrow('quota')
    expect(recovered).not.toHaveBeenCalled()
    failing = false
    store.write(profilesSlot, 'new-key')
    await store.flush()
    expect(recovered).toHaveBeenCalledOnce()
  })
})

describe('saved identities across encrypted writes', () => {
  const connection = {
    serviceSelection: 'opensource' as const,
    baseUrl: 'https://studio.test',
    accountId: 'team',
    userId: 'alice',
    apiKey: 'alice-key',
    adminApiKey: 'admin',
  }
  const bob = { ...connection, userId: 'bob', apiKey: 'bob-key' }
  const alice = { id: 'a', name: 'A', connection }
  const other = { id: 'b', name: 'B', connection: bob }
  const original = { activeId: 'a', profiles: [alice] }
  const write = (store: CredentialStorage, value: unknown) =>
    store.write(profilesSlot, JSON.stringify(value))
  const carol = { ...bob, userId: 'carol', apiKey: 'carol-key' }
  const peer = { ...other, connection: carol }
  const active = { ...connection, adminApiKey: bob.apiKey }
  const shared = {
    ...original,
    profiles: [{ ...alice, connection: active, identities: [bob] }],
  }
  const serialized = JSON.stringify(active)

  it('keeps a valid key reused after deleting only a local profile', () => {
    const old = { ...original, profiles: [alice, other] }
    const latest = { ...original, deletedIds: ['b'] }
    const added = { ...other, id: 'c', name: 'C' }
    const local = { ...old, profiles: [alice, other, added] }
    const merged = JSON.parse(
      mergeConnectionProfiles(
        JSON.stringify(latest),
        JSON.stringify(local),
        ['c'],
        new Map(old.profiles.map((p) => [p.id, p])),
      ),
    )
    expect(merged.profiles).toEqual([alice, added])
  })
  it('recovers an interrupted encrypted cleanup on reload', async () => {
    const { a, fail, reload } = await windows(original)
    fail()
    const next = forgetSavedUser(original, connection, 'team', 'alice')
    await expect(a.flush()).rejects.toThrow('quota')
    expect(next.profiles[0].connection.apiKey).toBe('')
    await reload()
    vi.stubGlobal('localStorage', memoryStorage())
    expect((await reload()).saved.profiles[0].connection.apiKey).toBe('')
  })
  it('rechecks a deletion that happens while encrypting a fallback', async () => {
    const { a } = await windows(original)
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    const spy = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockImplementationOnce(async (...args) => {
        const data = await encrypt(...args)
        revokeUser(connection)
        return data
      })
    a.write(connectionSlot, JSON.stringify(connection))
    await a.flush()
    expect(spy).toHaveBeenCalledTimes(2)
    expect(JSON.parse(a.read(connectionSlot)!)).toMatchObject({
      userId: '',
      apiKey: '',
      adminApiKey: 'admin',
    })
  })
  function use(store: CredentialStorage) {
    vi.spyOn(credentials, 'writeCredentialStorage').mockImplementation(
      store.write.bind(store),
    )
    vi.spyOn(credentials, 'readCredentialStorage').mockImplementation(
      store.read.bind(store),
    )
    vi.spyOn(credentials, 'flushCredentialStorage').mockImplementation(
      store.flush.bind(store),
    )
  }
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  async function windows(initial: unknown) {
    vi.stubGlobal('localStorage', memoryStorage())
    const { open, disk } = await fixture()
    async function load() {
      const store = open()
      await store.initialize()
      return store
    }
    const a = await load()
    await write(a, initial)
    const b = await load()
    use(a)
    const reload = async () => {
      const store = await load()
      await store.flush()
      return {
        saved: JSON.parse(store.read(profilesSlot)!),
        fallback: JSON.parse(store.read(connectionSlot) ?? 'null'),
      }
    }
    function fail(failed: string = profilesSlot) {
      const set = disk.setItem
      const spy = vi
        .spyOn(disk, 'setItem')
        .mockImplementation((slot, value) => {
          if (slot !== failed) return set(slot, value)
          spy.mockRestore()
          throw new Error('quota')
        })
    }
    return { a, b, reload, fail }
  }
  it.each([true, false])(
    'cleans both latest slots, locally visible: %s',
    async (visible) => {
      const local = {
        ...original,
        profiles: [{ ...alice, identities: visible ? [bob] : [] }],
      }
      const { a, b, reload } = await windows(local)
      const rotated = { ...connection, apiKey: 'new', adminApiKey: 'new-admin' }
      const latest = {
        ...alice,
        connection: rotated,
        identities: [{ ...carol, adminApiKey: undefined }, bob],
      }
      b.write(connectionSlot, JSON.stringify(visible ? bob : rotated))
      await write(b, { activeId: 'b', profiles: [latest, peer] })
      const next = forgetSavedUser(local, connection, 'team', 'bob')
      expect(next.profiles[0].identities).toEqual([])
      await a.flush()
      const { saved, fallback } = await reload()
      expect(saved).toEqual({
        activeId: 'b',
        profiles: [
          { ...latest, identities: [{ ...carol, adminApiKey: undefined }] },
          peer,
        ],
      })
      expect(fallback).toEqual(
        visible ? { ...bob, userId: '', apiKey: '' } : rotated,
      )
    },
  )
  it.each([
    'local history',
    'peer history',
    'interrupted',
    'stale write',
    'startup',
  ])('clears the encrypted fallback Admin key with %s', async (mode) => {
    const initial = mode === 'peer history' ? original : shared
    const { a, b, fail, reload } = await windows(initial)
    if (mode.endsWith('history')) {
      await b.write(connectionSlot, serialized)
      await write(b, shared)
    } else await a.write(connectionSlot, serialized)
    if (mode === 'startup') revokeUser(bob)
    else {
      if (mode === 'interrupted') fail(connectionSlot)
      forgetSavedUser(initial, connection, 'team', 'bob')
      if (mode === 'interrupted')
        await expect(a.flush()).rejects.toThrow('quota')
      else await a.flush()
      if (mode === 'stale write') await b.write(connectionSlot, serialized)
    }
    const expected = { ...active, adminApiKey: '' }
    expect((await reload()).fallback).toEqual(expected)
    vi.stubGlobal('localStorage', memoryStorage())
    expect((await reload()).fallback).toEqual(expected)
  })
  it('does not restore a deleted workbench user on a stale profile switch', async () => {
    const stale = {
      ...original,
      profiles: [{ ...alice, workbenchIdentity: bob }, peer],
    }
    const { a, b, reload } = await windows(stale)
    forgetSavedUser(stale, connection, 'team', 'bob')
    await a.flush()
    use(b)
    persistConnectionProfiles({ ...stale, activeId: 'b' }, { current: stale })
    await b.flush()
    const { saved } = await reload()
    expect(saved).toEqual({ activeId: 'b', profiles: [alice, peer] })
    expect(restoreSurface(saved.profiles[0], 'workbench')).toEqual(connection)
  })
  it('retries an unsaved profile without dropping its key', async () => {
    const { a, fail, reload } = await windows(original)
    const baseline = { current: original }
    const next = { ...original, profiles: [alice, other] }
    fail()
    persistConnectionProfiles(next, baseline)
    await expect(a.flush()).rejects.toThrow('quota')
    expect(baseline.current).toBe(original)
    persistConnectionProfiles(next, baseline)
    await a.flush()
    expect((await reload()).saved).toEqual(next)
  })
  it.each([true, false])(
    'retries encrypted setup after quota failure (existing: %s)',
    async (existing) => {
      const { completeStudioSetup } = await import('./onboarding')
      vi.stubGlobal('localStorage', memoryStorage())
      vi.stubGlobal('sessionStorage', memoryStorage())
      const { fail, reload } = await windows(original)
      const next = existing ? { ...connection, apiKey: 'replacement' } : bob
      const save = () =>
        completeStudioSetup(next, 'B', existing ? 'a' : undefined)
      fail()
      await expect(save()).rejects.toThrow('quota')
      await save()
      const { saved, fallback } = await reload()
      expect(saved.profiles.at(-1).connection).toEqual(next)
      expect(saved.profiles).toHaveLength(existing ? 1 : 2)
      expect(fallback).toEqual(next)
    },
  )
})
