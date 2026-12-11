// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getManagementKey,
  setManagementKey,
} from '#/features/admin/gateway/lib/management-key'
import { createOvClient } from '#/shared/api/ov-client/client'
import {
  initializeSessionSecretStorage,
  readSessionSecret,
  removeSessionSecret,
  resetSessionSecretStorageForTests,
  writeSessionSecret,
} from '#/shared/lib/session-secret-storage'

function createMockIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>()
  return {
    open: () => {
      const request: Record<string, unknown> = {}
      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string) => {
          if (!stores.has(name)) stores.set(name, new Map())
        },
        transaction: (storeName: string) => {
          const store = stores.get(storeName) ?? new Map<string, unknown>()
          stores.set(storeName, store)
          const tx: Record<string, unknown> = {
            objectStore: () => ({
              get: (key: string) => {
                const getReq: Record<string, unknown> = {}
                queueMicrotask(() => {
                  getReq.result = store.get(key)
                  ;(getReq.onsuccess as (() => void) | undefined)?.()
                  queueMicrotask(() => {
                    ;(tx.oncomplete as (() => void) | undefined)?.()
                  })
                })
                return getReq
              },
              add: (value: unknown, key: string) => {
                store.set(key, value)
              },
              put: (value: unknown, key: string) => {
                store.set(key, value)
              },
            }),
          }
          return tx
        },
        close: () => {},
      }
      queueMicrotask(() => {
        request.result = db
        if (stores.size === 0) {
          ;(request.onupgradeneeded as (() => void) | undefined)?.()
        }
        ;(request.onsuccess as (() => void) | undefined)?.()
      })
      return request
    },
  } as unknown as IDBFactory
}

afterEach(() => {
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
  resetSessionSecretStorageForTests()
})

describe('session-secret-storage', () => {
  it('encrypts secrets with AES-GCM so plaintext never appears in sessionStorage', () => {
    writeSessionSecret('ov_test_key', 'sk-super-secret-token')

    const raw = window.sessionStorage.getItem('ov_test_key')
    expect(raw).toBeTruthy()
    expect(raw).not.toContain('sk-super-secret-token')
    expect(JSON.parse(raw!).format).toBe('ov-session-aes-gcm-v1')
    expect(readSessionSecret('ov_test_key')).toBe('sk-super-secret-token')
  })

  it('persists the encryption key in IndexedDB so secrets survive a same-tab page reload', async () => {
    const idb = createMockIndexedDb()
    await initializeSessionSecretStorage(idb)

    setManagementKey('https://gateway.test', 'ovgm-survives-reload')
    const rawBeforeReload = window.sessionStorage.getItem(
      'gateway-management-key:https://gateway.test',
    )
    expect(rawBeforeReload).toBeTruthy()
    expect(rawBeforeReload).not.toContain('ovgm-survives-reload')

    // Simulate a browser page refresh: JS memory is cleared while sessionStorage and IndexedDB persist.
    resetSessionSecretStorageForTests()
    await initializeSessionSecretStorage(idb)

    expect(getManagementKey('https://gateway.test')).toBe(
      'ovgm-survives-reload',
    )
    expect(
      window.sessionStorage.getItem(
        'gateway-management-key:https://gateway.test',
      ),
    ).toBe(rawBeforeReload)
  })

  it('migrates legacy plaintext secrets and keeps them readable across reload', async () => {
    const idb = createMockIndexedDb()
    await initializeSessionSecretStorage(idb)
    window.sessionStorage.setItem(
      'gateway-management-key:https://gateway.test',
      'ovgm-legacy-plain',
    )

    expect(getManagementKey('https://gateway.test')).toBe('ovgm-legacy-plain')
    const migrated = window.sessionStorage.getItem(
      'gateway-management-key:https://gateway.test',
    )
    expect(migrated).not.toContain('ovgm-legacy-plain')

    resetSessionSecretStorageForTests()
    await initializeSessionSecretStorage(idb)
    expect(getManagementKey('https://gateway.test')).toBe('ovgm-legacy-plain')
  })

  it('falls back to an in-memory key without throwing when IndexedDB is denied', async () => {
    const deniedIdb = {
      open: () => {
        throw new Error('access denied')
      },
    } as unknown as IDBFactory

    await expect(
      initializeSessionSecretStorage(deniedIdb),
    ).resolves.toBeUndefined()

    writeSessionSecret('ov_test_key', 'sk-fallback-secret')
    const raw = window.sessionStorage.getItem('ov_test_key')
    expect(raw).toBeTruthy()
    expect(raw).not.toContain('sk-fallback-secret')
    expect(readSessionSecret('ov_test_key')).toBe('sk-fallback-secret')
  })

  it('rejects ciphertext swapped across storage keys', () => {
    writeSessionSecret('slot-a', 'secret-a')
    const raw = window.sessionStorage.getItem('slot-a')!
    window.sessionStorage.setItem('slot-b', raw)

    expect(readSessionSecret('slot-b')).toBe('')
    expect(window.sessionStorage.getItem('slot-b')).toBeNull()
  })

  it('removes the entry when cleared or written as empty string', () => {
    writeSessionSecret('slot-a', 'secret-a')
    writeSessionSecret('slot-a', '')
    expect(window.sessionStorage.getItem('slot-a')).toBeNull()

    writeSessionSecret('slot-b', 'secret-b')
    removeSessionSecret('slot-b')
    expect(window.sessionStorage.getItem('slot-b')).toBeNull()
  })

  it('keeps createOvClient out of sessionStorage by default and encrypts opt-in / gateway keys', () => {
    createOvClient({
      baseUrl: 'http://openviking.test',
      connection: { apiKey: 'ephemeral-admin-key' },
    })
    expect(window.sessionStorage.getItem('ov_console_api_key')).toBeNull()

    createOvClient({
      apiKeyStorageKey: 'custom_session_key',
      baseUrl: 'http://openviking.test',
      connection: { apiKey: 'opt-in-secret-key' },
    })
    const optInRaw = window.sessionStorage.getItem('custom_session_key')
    expect(optInRaw).toBeTruthy()
    expect(optInRaw).not.toContain('opt-in-secret-key')

    setManagementKey('https://gateway.test', 'ovgm-secret-value')
    const gwRaw = window.sessionStorage.getItem(
      'gateway-management-key:https://gateway.test',
    )
    expect(gwRaw).toBeTruthy()
    expect(gwRaw).not.toContain('ovgm-secret-value')
    expect(getManagementKey('https://gateway.test')).toBe('ovgm-secret-value')
  })
})
