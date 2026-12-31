// @vitest-environment jsdom
import {
  PROFILES_STORAGE_KEY,
  readConnectionProfiles,
} from '#legacy/features/connection/lib/profiles'
import { resolveApiKeyAuth } from '#legacy/shared/api/auth'
import { identifyServiceProvider } from '#legacy/shared/lib/studio-service'
import { afterEach, expect, it, vi } from 'vitest'

const url = 'https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking'
vi.mock('#legacy/features/connection/lib/credential-storage', () => ({
  readCredentialStorage: (slot: string) => localStorage.getItem(slot),
}))
afterEach(() => localStorage.clear())

it('recognizes the official BytePlus URL and rejects look-alike hosts', () => {
  expect(identifyServiceProvider(url)).toBe('byteplus')
  expect(resolveApiKeyAuth(url)).toBe('bearer')
  expect(
    identifyServiceProvider(
      'https://api.vikingdb.ap-southeast-1.bytepluses.com.evil.example/openviking',
    ),
  ).toBe('opensource')
})

it.each(['byteplus', 'opensource'] as const)(
  'reads a BytePlus profile saved as %s from the storage shared with the new UI',
  (serviceSelection) => {
    const connection = {
      serviceSelection,
      baseUrl: url,
      apiKey: 'user-key',
      adminApiKey: '',
      accountId: 'default',
      userId: 'default',
    }
    localStorage.setItem(
      PROFILES_STORAGE_KEY,
      JSON.stringify({
        activeId: 'cloud',
        profiles: [{ id: 'cloud', name: 'Cloud', connection }],
      }),
    )
    const fallback = { ...connection, baseUrl: 'http://127.0.0.1:1933' }
    expect(readConnectionProfiles(fallback).profiles[0]).toEqual({
      id: 'cloud',
      name: 'Cloud',
      connection: { ...connection, serviceSelection: 'byteplus' },
    })
  },
)
