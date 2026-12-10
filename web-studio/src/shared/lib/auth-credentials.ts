export interface JwtExpiryInfo {
  validFormat: boolean
  hasExp: boolean
  expMs: number | null
  remainingMs: number | null
  expired: boolean
  expiringSoon: boolean
}

const EXPIRING_SOON_WINDOW_MS = 5 * 60 * 1000

/** Encode UTF-8 username:password into a standard HTTP Basic auth token. */
export function encodeBasicAuthToken(
  username: string,
  password: string,
): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary)
}

/** Decode only the username portion from a Basic auth token without exposing password. */
export function decodeBasicAuthUsername(token: string): string {
  const normalized = token.trim().replace(/^Basic\s+/i, '')
  if (!normalized) return ''
  try {
    const binary = atob(normalized)
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    const decoded = new TextDecoder().decode(bytes)
    const separator = decoded.indexOf(':')
    return separator >= 0 ? decoded.slice(0, separator) : ''
  } catch {
    return ''
  }
}

/** Trim whitespace and strip any leading "Bearer " prefix from an OIDC JWT. */
export function normalizeOidcToken(raw: string): string {
  return raw
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim()
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!segment) return null
  try {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** Inspect an unverified JWT payload's `exp` claim for UX hints and expiry prompts. */
export function inspectJwtExpiry(
  raw: string,
  nowMs: number = Date.now(),
): JwtExpiryInfo {
  const token = normalizeOidcToken(raw)
  const segments = token.split('.')
  if (segments.length !== 3 || segments.some((part) => !part)) {
    return {
      validFormat: false,
      hasExp: false,
      expMs: null,
      remainingMs: null,
      expired: false,
      expiringSoon: false,
    }
  }
  const payload = decodeBase64UrlJson(segments[1])
  if (!payload) {
    return {
      validFormat: false,
      hasExp: false,
      expMs: null,
      remainingMs: null,
      expired: false,
      expiringSoon: false,
    }
  }
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
    return {
      validFormat: true,
      hasExp: false,
      expMs: null,
      remainingMs: null,
      expired: false,
      expiringSoon: false,
    }
  }
  const expMs = payload.exp * 1000
  const remainingMs = expMs - nowMs
  const expired = remainingMs <= 0
  return {
    validFormat: true,
    hasExp: true,
    expMs,
    remainingMs,
    expired,
    expiringSoon: !expired && remainingMs <= EXPIRING_SOON_WINDOW_MS,
  }
}
