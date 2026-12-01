import {
  CREDENTIAL_SLOTS,
  CredentialStorage,
} from '#/features/connection/lib/credential-storage'
import { mergeConnectionProfiles } from '#/features/connection/lib/profiles'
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
  it('adopts a record saved by another tab and saves the newest switch', async () => {
    const f = await fixture()
    const first = f.open()
    const second = f.open()
    await first.initialize()
    await second.initialize()
    first.write(profilesSlot, 'first-window-key')
    await first.flush()
    second.write(profilesSlot, 'second-window-key')
    await second.flush()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(reloaded.read(profilesSlot)).toBe('second-window-key')
  })
  it('merges a whole-slot save into what another window stored meanwhile', async () => {
    const f = await fixture()
    const merge = (stored: string | null, incoming: string) =>
      JSON.stringify([
        ...new Set([
          ...(stored ? (JSON.parse(stored) as string[]) : []),
          ...(JSON.parse(incoming) as string[]),
        ]),
      ])
    const first = f.open()
    const second = f.open()
    await first.initialize()
    await second.initialize()
    first.write(profilesSlot, '["first-window"]')
    await first.flush()
    second.write(profilesSlot, '["second-window"]', merge)
    await second.flush()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(JSON.parse(reloaded.read(profilesSlot)!)).toEqual([
      'first-window',
      'second-window',
    ])
  })
  it('merges the newest record when a failed save is retried', async () => {
    const f = await fixture()
    const merge = (stored: string | null, incoming: string) =>
      JSON.stringify([
        ...new Set([
          ...(stored ? (JSON.parse(stored) as string[]) : []),
          ...(JSON.parse(incoming) as string[]),
        ]),
      ])
    let fail = true
    const disk = {
      ...f.disk,
      setItem: (slot: string, value: string) => {
        if (fail) throw new Error('quota')
        f.disk.setItem(slot, value)
      },
    }
    const store = new CredentialStorage(disk, f.getKey)
    await store.initialize()
    store.write(profilesSlot, '["this-window"]', merge)
    await expect(store.flush()).rejects.toThrow('quota')
    const other = f.open()
    await other.initialize()
    other.write(profilesSlot, '["other-window"]')
    await other.flush()
    fail = false
    await store.retry()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(JSON.parse(reloaded.read(profilesSlot)!)).toEqual([
      'other-window',
      'this-window',
    ])
  })
  it('keeps another window edit when this window only switches profile', async () => {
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
    const reloaded = f.open()
    await reloaded.initialize()
    const stored = JSON.parse(reloaded.read(profilesSlot)!)
    expect(stored.profiles[0].connection.apiKey).toBe('rotated-key')
    expect(stored.activeId).toBe('second')
  })
  it('applies a merger only to the write that passed one', async () => {
    const f = await fixture()
    const store = f.open()
    await store.initialize()
    const merge = (stored: string | null) => stored ?? '[]'
    store.write(profilesSlot, '["merged"]', merge)
    await store.flush()
    const merged = f.open()
    await merged.initialize()
    expect(JSON.parse(merged.read(profilesSlot)!)).toEqual([])
    // No merger on this write: the record must be stored as it is.
    store.write(profilesSlot, '["plain"]')
    await store.flush()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(JSON.parse(reloaded.read(profilesSlot)!)).toEqual(['plain'])
  })
  it('runs the persistence hook only after a write lands, including a retry', async () => {
    const f = await fixture()
    const persisted = vi.fn()
    let fail = true
    const disk = {
      ...f.disk,
      setItem: (slot: string, value: string) => {
        if (fail) throw new Error('quota')
        f.disk.setItem(slot, value)
      },
    }
    const store = new CredentialStorage(disk, f.getKey)
    await store.initialize()
    store.write(connectionSlot, 'value', undefined, persisted)
    await expect(store.flush()).rejects.toThrow('quota')
    expect(persisted).not.toHaveBeenCalled()
    fail = false
    await store.retry()
    expect(persisted).toHaveBeenCalledOnce()
  })
  it('reports a quota failure separately and saves it on retry', async () => {
    const f = await fixture()
    const failures: string[] = []
    let fail = true
    const disk = {
      ...f.disk,
      setItem: (slot: string, value: string) => {
        if (fail) throw new DOMException('quota', 'QuotaExceededError')
        f.disk.setItem(slot, value)
      },
    }
    const store = new CredentialStorage(disk, f.getKey, (failure) =>
      failures.push(failure),
    )
    await store.initialize()
    store.write(connectionSlot, 'late-key')
    await expect(store.flush()).rejects.toThrow('quota')
    expect(failures).toEqual(['quota'])
    fail = false
    await store.retry()
    const reloaded = f.open()
    await reloaded.initialize()
    expect(reloaded.read(connectionSlot)).toBe('late-key')
  })
})
