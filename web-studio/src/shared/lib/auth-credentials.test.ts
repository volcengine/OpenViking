import { describe, expect, it } from 'vitest'

import {
  decodeBasicAuthUsername,
  encodeBasicAuthToken,
  inspectJwtExpiry,
  normalizeOidcToken,
} from './auth-credentials'

function makeJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
  return `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(payload)}.signature`
}

describe('auth credentials helpers', () => {
  it('encodes and decodes UTF-8 Basic Auth tokens while preserving colons in passwords', () => {
    const token = encodeBasicAuthToken('alice_张', 'p@ss:word:123')
    expect(decodeBasicAuthUsername(token)).toBe('alice_张')
    expect(decodeBasicAuthUsername(`Basic ${token}`)).toBe('alice_张')
  })

  it('normalizes OIDC tokens with or without Bearer prefix', () => {
    expect(normalizeOidcToken('  Bearer eyJ.abc.def  ')).toBe('eyJ.abc.def')
    expect(normalizeOidcToken('bearer   eyJ.abc.def')).toBe('eyJ.abc.def')
    expect(normalizeOidcToken('eyJ.abc.def')).toBe('eyJ.abc.def')
  })

  it('inspects JWT expiration windows accurately', () => {
    const now = 1_700_000_000_000
    const healthy = inspectJwtExpiry(
      makeJwt({ exp: Math.floor(now / 1000) + 1800 }),
      now,
    )
    expect(healthy).toMatchObject({
      validFormat: true,
      hasExp: true,
      expired: false,
      expiringSoon: false,
    })

    const soon = inspectJwtExpiry(
      `Bearer ${makeJwt({ exp: Math.floor(now / 1000) + 120 })}`,
      now,
    )
    expect(soon).toMatchObject({
      validFormat: true,
      hasExp: true,
      expired: false,
      expiringSoon: true,
    })

    const expired = inspectJwtExpiry(
      makeJwt({ exp: Math.floor(now / 1000) - 10 }),
      now,
    )
    expect(expired).toMatchObject({
      validFormat: true,
      hasExp: true,
      expired: true,
      expiringSoon: false,
    })

    expect(inspectJwtExpiry('not-a-jwt', now)).toMatchObject({
      validFormat: false,
      hasExp: false,
      expired: false,
    })
  })
})
