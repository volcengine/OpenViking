import {
  createConnectionHealthHeaders,
  resolveConnectionHealthApiKey,
} from '#legacy/features/connection/lib/auth'
import { describe, expect, it } from 'vitest'

describe('legacy dev/trusted auth compatibility (PR #9197 sync)', () => {
  it('includes asserted account and user headers in dev mode without an API key', () => {
    const headers = createConnectionHealthHeaders(
      {
        serviceSelection: 'opensource',
        baseUrl: 'http://127.0.0.1:1933',
        apiKey: '',
        adminApiKey: '',
        accountId: 'team-a',
        userId: 'alice',
        authMode: 'dev',
      },
      'data',
      'dev',
    )

    expect(headers['X-OpenViking-Account']).toBe('team-a')
    expect(headers['X-OpenViking-User']).toBe('alice')
    expect(headers['X-API-Key']).toBeUndefined()
  })

  it('falls back to connection.authMode and prefers adminApiKey in trusted mode', () => {
    const connection = {
      serviceSelection: 'opensource' as const,
      baseUrl: 'http://127.0.0.1:1933',
      apiKey: 'user-key',
      adminApiKey: 'root-key',
      accountId: 'team-a',
      userId: 'alice',
      authMode: 'trusted' as const,
    }

    expect(resolveConnectionHealthApiKey(connection, 'data')).toBe('root-key')
    const headers = createConnectionHealthHeaders(connection, 'data')
    expect(headers['X-API-Key']).toBe('root-key')
    expect(headers['X-OpenViking-Account']).toBe('team-a')
    expect(headers['X-OpenViking-User']).toBe('alice')
  })
})
