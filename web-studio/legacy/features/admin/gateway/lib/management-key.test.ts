// @vitest-environment jsdom
import {
  getManagementKey,
  lockManagementKey,
  setManagementKey,
} from '#legacy/features/admin/gateway/lib/management-key'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  initializeSessionSecretStorage,
  readSessionSecret,
  writeSessionSecret,
} from '../../../../../src/shared/lib/session-secret-storage'

describe('legacy gateway management-key session secret compatibility', () => {
  const baseUrl = 'http://127.0.0.1:1933'
  const storageKey = `gateway-management-key:${baseUrl}`

  beforeEach(async () => {
    sessionStorage.clear()
    await initializeSessionSecretStorage()
  })

  afterEach(() => {
    sessionStorage.clear()
  })

  it('decrypts encrypted management keys written by the new UI', () => {
    writeSessionSecret(storageKey, 'gw-secret-from-next')

    const raw = sessionStorage.getItem(storageKey)
    expect(raw).toContain('ov-session-aes-gcm-v1')
    expect(getManagementKey(baseUrl)).toBe('gw-secret-from-next')
  })

  it('writes encrypted management keys readable by the new UI and clears on lock', () => {
    setManagementKey(baseUrl, 'gw-secret-from-legacy')

    const raw = sessionStorage.getItem(storageKey)
    expect(raw).toContain('ov-session-aes-gcm-v1')
    expect(readSessionSecret(storageKey)).toBe('gw-secret-from-legacy')

    lockManagementKey(baseUrl)
    expect(getManagementKey(baseUrl)).toBe('')
    expect(sessionStorage.getItem(storageKey)).toBeNull()
  })
})
