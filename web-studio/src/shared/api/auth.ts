import type { ServiceSelection } from '#/shared/lib/studio-service'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'
import { normalizeOidcToken } from '#/shared/lib/auth-credentials'
import type { ServerMode } from '#/shared/types/auth'

export type ApiKeyAuth = 'header' | 'bearer' | 'basic'

export function resolveApiKeyAuth(
  baseUrl: string,
  selection: ServiceSelection = 'auto',
  serverMode?: ServerMode,
): ApiKeyAuth {
  if (resolveConfiguredServiceProvider(baseUrl, selection) === 'volcengine') {
    return 'bearer'
  }
  if (serverMode === 'oidc') {
    return 'bearer'
  }
  if (serverMode === 'ldap') {
    return 'basic'
  }
  return 'header'
}

export function createApiKeyHeaders(
  apiKey: string,
  auth: ApiKeyAuth,
): Record<string, string> {
  const trimmed = apiKey.trim()
  if (!trimmed) return {}
  if (auth === 'bearer') {
    const token = normalizeOidcToken(trimmed)
    return token ? { Authorization: `Bearer ${token}` } : {}
  }
  if (auth === 'basic') {
    const token = trimmed.replace(/^Basic\s+/i, '').trim()
    return token ? { Authorization: `Basic ${token}` } : {}
  }
  return { 'X-API-Key': trimmed }
}
