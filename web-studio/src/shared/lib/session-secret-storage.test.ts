// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import {
  getManagementKey,
  setManagementKey,
} from '#/features/admin/gateway/lib/management-key'
import { createOvClient } from '#/shared/api/ov-client/client'
import {
  readSessionSecret,
  removeSessionSecret,
  writeSessionSecret,
} from '#/shared/lib/session-secret-storage'

afterEach(() => {
  window.sessionStorage.clear()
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
