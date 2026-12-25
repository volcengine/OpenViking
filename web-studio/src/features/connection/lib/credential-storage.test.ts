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
import { describe, expect, it, vi } from 'vitest'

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

it.each([false, true])(
  'deletes only the target from the latest encrypted profiles (visible in stale window: %s)',
  async (visible) => {
    const f = await fixture()
    const connection = {
      serviceSelection: 'opensource' as const,
      baseUrl: 'http://studio.test',
      userId: 'alice',
      accountId: 'default',
      apiKey: 'old-key',
      adminApiKey: 'old-admin',
    }
    const bob = { ...connection, userId: 'bob', apiKey: 'bob-key' }
    const profile = {
      id: 'a',
      name: 'A',
      connection,
      identities: visible ? [bob] : [],
    }
    const original = { activeId: 'a', profiles: [profile] }
    const windowA = f.open()
    const windowB = f.open()
    await windowA.initialize()
    windowA.write(profilesSlot, JSON.stringify(original))
    await windowA.flush()
    await windowB.initialize()
    const updated = {
      ...connection,
      apiKey: 'rotated',
      adminApiKey: 'rotated-admin',
    }
    const other = { ...connection, userId: 'carol', apiKey: 'carol-key' }
    const latest = {
      activeId: 'b',
      profiles: [
        { ...profile, connection: updated, identities: [other, bob] },
        { id: 'b', name: 'B', connection: other },
      ],
    }
    const fallback = visible ? { ...bob, adminApiKey: 'new-admin' } : updated
    windowB.write(connectionSlot, JSON.stringify(fallback))
    windowB.write(profilesSlot, JSON.stringify(latest))
    await windowB.flush()
    const write = vi
      .spyOn(credentials, 'writeCredentialStorage')
      .mockImplementation(windowA.write.bind(windowA))
    const read = vi
      .spyOn(credentials, 'readCredentialStorage')
      .mockImplementation(windowA.read.bind(windowA))
    try {
      const local = forgetSavedUser(original, connection, 'default', 'bob')
      expect(local.profiles[0].identities).toEqual([])
      await windowA.flush()
    } finally {
      read.mockRestore()
      write.mockRestore()
    }
    const reloaded = f.open()
    await reloaded.initialize()
    const saved = JSON.parse(reloaded.read(profilesSlot)!)
    expect(
      saved.profiles[0].identities.map((i: { userId: string }) => i.userId),
    ).toEqual(['carol'])
    expect(saved.profiles[0].connection).toEqual(updated)
    expect(saved.profiles[1]).toEqual(latest.profiles[1])
    expect(saved.activeId).toBe('b')
    expect(JSON.parse(reloaded.read(connectionSlot)!)).toEqual(
      visible ? { ...fallback, userId: '', apiKey: '' } : fallback,
    )
  },
)

it('does not restore a deleted workbench identity when a stale window switches profiles', async () => {
  const f = await fixture()
  const connection = {
    serviceSelection: 'opensource' as const,
    baseUrl: 'http://studio.test',
    accountId: 'default',
    userId: 'alice',
    apiKey: 'alice-key',
    adminApiKey: 'admin-key',
  }
  const bob = { accountId: 'default', userId: 'bob', apiKey: 'bob-key' }
  const original = {
    activeId: 'p',
    profiles: [
      { id: 'p', name: 'P', connection, workbenchIdentity: bob },
      {
        id: 'q',
        name: 'Q',
        connection: { ...connection, userId: 'carol', apiKey: 'carol-key' },
      },
    ],
  }
  const a = f.open()
  const b = f.open()
  await a.initialize()
  a.write(profilesSlot, JSON.stringify(original))
  await a.flush()
  await b.initialize()
  const write = vi
    .spyOn(credentials, 'writeCredentialStorage')
    .mockImplementation(a.write.bind(a))
  const read = vi
    .spyOn(credentials, 'readCredentialStorage')
    .mockImplementation(a.read.bind(a))
  try {
    forgetSavedUser(original, connection, 'default', 'bob')
    await a.flush()
    const stale = JSON.parse(b.read(profilesSlot)!)
    const switched = { ...stale, activeId: 'q' }
    write.mockImplementation(b.write.bind(b))
    persistConnectionProfiles(switched, { current: stale })
    await b.flush()
  } finally {
    read.mockRestore()
    write.mockRestore()
  }
  const reloaded = f.open()
  await reloaded.initialize()
  const saved = JSON.parse(reloaded.read(profilesSlot)!)
  expect(saved.activeId).toBe('q')
  expect(restoreSurface(saved.profiles[0], 'workbench')).toEqual(connection)
  expect(saved.profiles[0].workbenchIdentity).toBeUndefined()
  expect(saved.profiles[1]).toEqual(original.profiles[1])
})

it('keeps a new profile key when retrying a failed encrypted save', async () => {
  const f = await fixture()
  const store = f.open()
  await store.initialize()
  const connection = {
    serviceSelection: 'opensource' as const,
    baseUrl: 'http://studio.test',
    accountId: 'default',
    userId: 'alice',
    apiKey: 'alice-key',
    adminApiKey: '',
  }
  const profile = { id: 'p', name: 'P', connection }
  const original = { activeId: 'p', profiles: [profile] }
  const next = {
    ...original,
    profiles: [
      profile,
      {
        id: 'q',
        name: 'Q',
        connection: { ...connection, userId: 'bob', apiKey: 'bob-key' },
      },
    ],
  }
  store.write(profilesSlot, JSON.stringify(original))
  await store.flush()
  const write = vi
    .spyOn(credentials, 'writeCredentialStorage')
    .mockImplementation(store.write.bind(store))
  const disk = vi.spyOn(f.disk, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota')
  })
  try {
    const baseline = { current: original }
    persistConnectionProfiles(next, baseline)
    await expect(store.flush()).rejects.toThrow('quota')
    expect(baseline.current).toBe(original)
    persistConnectionProfiles(next, baseline)
    await store.flush()
    expect(baseline.current).toBe(next)
    const reloaded = f.open()
    await reloaded.initialize()
    expect(
      JSON.parse(reloaded.read(profilesSlot)!).profiles[1].connection.apiKey,
    ).toBe('bob-key')
  } finally {
    disk.mockRestore()
    write.mockRestore()
  }
})
