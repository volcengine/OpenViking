import { forgetUser } from '#/features/connection/lib/forget-user'
import {
  CREDENTIAL_SLOTS,
  CredentialStorage,
} from '#/features/connection/lib/credential-storage'
import {
  mergeConnectionProfiles,
  updateActiveProfile,
} from '#/features/connection/lib/profiles'
import { rememberSurface } from '#/features/connection/lib/surface-context'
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

const user = {
  baseUrl: 'https://studio.test',
  serviceSelection: 'opensource' as const,
  accountId: 'team',
  userId: 'bob',
  apiKey: 'old',
  adminApiKey: 'root',
}

async function deletionFixture(original: object, connection: object) {
  const { open, disk } = await fixture()
  disk.setItem(profilesSlot, JSON.stringify(original))
  disk.setItem(connectionSlot, JSON.stringify(connection))
  const store = open()
  await store.initialize()
  const storage = {
    writeCredentialStorage: store.write.bind(store),
    flushCredentialStorage: () => store.flush(),
  }
  const save = disk.setItem
  function fail(failed: string | null) {
    disk.setItem = (slot, value) => {
      if (slot === failed || failed === 'both') throw Error('quota')
      save(slot, value)
    }
  }
  return { open, store, storage, fail, retry: vi.fn() }
}

it.each([
  connectionSlot,
  profilesSlot,
  'both',
  'recovered',
  'late retry',
  'overlap',
])(
  'preserves a reselected trusted user after failed cleanup (%s)',
  async (scenario) => {
    const bob = {
      ...user,
      apiKey: '',
      adminApiKey: '',
      authMode: 'trusted' as const,
    }
    const carol = { ...bob, userId: 'carol' }
    const profiles = [bob, carol].map((connection) => ({
      id: connection.userId,
      name: connection.userId,
      connection,
    }))
    const original = { activeId: 'bob', profiles }
    const { open, store, storage, fail, retry } = await deletionFixture(
      original,
      bob,
    )
    fail(CREDENTIAL_SLOTS.find((s) => s === scenario) ?? 'both')
    let job = forgetUser(original, bob, bob, bob)
    await job.persist(storage, retry)
    if (scenario === 'overlap') {
      job = forgetUser(job.catalog, job.active, job.fallback, carol)
      await job.persist(storage, retry)
    }
    expect(retry).toHaveBeenCalledTimes(scenario === 'overlap' ? 2 : 1)
    fail(null)
    const write = (next: typeof job.catalog) => {
      store.write(connectionSlot, JSON.stringify(next.profiles[0].connection))
      store.write(profilesSlot, JSON.stringify(next), (stored, value) =>
        mergeConnectionProfiles(stored, value, ['bob']),
      )
    }
    if (scenario === 'recovered') {
      write(job.catalog)
      await store.flush()
    }
    const next = updateActiveProfile(job.catalog, bob, true)
    next.profiles[0] = rememberSurface(next.profiles[0], bob, 'workbench')
    write(next)
    const check = async () => {
      const restored = open()
      await restored.initialize()
      expect.soft(JSON.parse(restored.read(connectionSlot)!)).toMatchObject(bob)
      const saved = JSON.parse(restored.read(profilesSlot)!).profiles
      expect.soft(saved[0]).toMatchObject({
        connection: bob,
        workbenchIdentity: { userId: 'bob' },
      })
      expect
        .soft(saved[1].connection.userId)
        .toBe(scenario === 'overlap' ? '' : 'carol')
    }
    if (scenario !== 'late retry') {
      await store.flush()
      await check()
    }
    for (const [again] of retry.mock.calls.reverse()) await again()
    await store.flush()
    expect(JSON.parse(store.read(connectionSlot)!)).toMatchObject(bob)
    await check()
  },
)

it.each([null, profilesSlot, connectionSlot])(
  'cleans both encrypted slots after another window saves (failed slot: %s)',
  async (failed) => {
    const bob = user
    const profiles = ['old', 'rotated'].map((id) => ({
      id,
      name: id,
      connection: { ...bob, apiKey: id },
    }))
    const original = { activeId: 'rotated', profiles }
    const { open, store, storage, fail, retry } = await deletionFixture(
      original,
      bob,
    )
    const other = open()
    await other.initialize()
    const carol = { ...bob, userId: 'carol', apiKey: 'new' }
    const { adminApiKey, ...fresh } = { ...bob, apiKey: 'replacement' }
    const latest = {
      ...profiles[0],
      id: 'other',
      connection: carol,
      identities: [bob, fresh],
    }
    other.write(
      profilesSlot,
      JSON.stringify({ ...original, profiles: [...profiles, latest] }),
    )
    const reused = { ...carol, adminApiKey: 'rotated' }
    other.write(
      connectionSlot,
      JSON.stringify(failed === connectionSlot ? bob : reused),
    )
    await other.flush()
    fail(failed)
    const deletion = forgetUser(original, bob, bob, bob)
    await deletion.persist(storage, retry)
    if (failed) {
      expect(retry).toHaveBeenCalledOnce()
      await retry.mock.calls[0][0]()
      expect(retry).toHaveBeenCalledTimes(2)
      fail(null)
      if (failed === profilesSlot) {
        other.write(connectionSlot, JSON.stringify({ ...fresh, adminApiKey }))
        await other.flush()
        // An ordinary edit before retry must not bring back untouched credentials.
        deletion.catalog.profiles[0].name = 'Edited'
        store.write(
          profilesSlot,
          JSON.stringify(deletion.catalog),
          (stored, incoming) =>
            mergeConnectionProfiles(stored, incoming, ['old']),
        )
        await store.flush()
        const pending = JSON.parse(store.read(profilesSlot)!).profiles
        expect(pending[0].name).toBe('Edited')
        expect(pending[1].connection.apiKey).toBe('')
        expect(pending[2].identities).toEqual([fresh])
        profiles[0].name = 'Edited'
      }
      await retry.mock.calls[1][0]()
    } else expect(retry).not.toHaveBeenCalled()
    await store.flush()
    const restored = open()
    await restored.initialize()
    const saved = restored.read(profilesSlot)!
    const clean = { ...bob, userId: '', apiKey: '' }
    expect(JSON.parse(restored.read(connectionSlot)!)).toEqual(
      failed === profilesSlot
        ? { ...bob, apiKey: 'replacement' }
        : failed === connectionSlot
          ? clean
          : { ...carol, adminApiKey: '' },
    )
    expect(JSON.parse(mergeConnectionProfiles(saved, saved, []))).toEqual({
      ...original,
      profiles: [
        ...profiles.map((p) => ({ ...p, connection: clean })),
        { ...latest, identities: [fresh] },
      ],
    })
  },
)
