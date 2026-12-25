import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_CONNECTION,
  detectConnectionIdentity,
} from '#/features/connection/lib/connection-runtime'
import { fetchServerHealth } from '#/features/connection/lib/health'

const { getHealthMock } = vi.hoisted(() => ({
  getHealthMock: vi.fn(),
}))

vi.mock('#/shared/api/ov-client/index', () => ({
  getHealth: getHealthMock,
  ovClient: { getOptions: () => ({}) },
}))

describe('fetchServerHealth', () => {
  beforeEach(() => {
    getHealthMock.mockReset()
    getHealthMock.mockResolvedValue({
      data: { auth_mode: 'api_key', role: 'user' },
    })
  })

  it('reuses an identical health probe during connection initialization', async () => {
    const headers = {
      'X-API-Key': 'user-key',
      'X-OpenViking-Account': 'default',
      'X-OpenViking-User': 'alice',
    }

    const first = fetchServerHealth('http://localhost:1933/', headers)
    const second = fetchServerHealth('http://localhost:1933', headers)

    await expect(Promise.all([first, second])).resolves.toEqual([
      { auth_mode: 'api_key', role: 'user' },
      { auth_mode: 'api_key', role: 'user' },
    ])
    expect(getHealthMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeout: 10000 }),
    )
    expect(getHealthMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a revoked key even if an identical probe just succeeded', async () => {
    const user = {
      ...DEFAULT_CONNECTION,
      baseUrl: 'https://studio.test',
      userId: 'bob',
      apiKey: 'old',
    }
    const verify = (signal?: AbortSignal) =>
      detectConnectionIdentity(user, 'data', signal)
    await verify()
    getHealthMock.mockRejectedValueOnce(new Error('401'))
    await expect(verify()).rejects.toThrow('401')
    const { signal } = new AbortController()
    await verify(signal)
    expect(getHealthMock.mock.lastCall?.[0].signal).toBe(signal)
  })

  it('does not share health probes across credentials', async () => {
    await Promise.all([
      fetchServerHealth('http://localhost:1934', {
        'X-API-Key': 'first-key',
      }),
      fetchServerHealth('http://localhost:1934', {
        'X-API-Key': 'second-key',
      }),
    ])

    expect(getHealthMock).toHaveBeenCalledTimes(2)
  })
})
