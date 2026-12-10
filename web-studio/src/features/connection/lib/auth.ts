import type { ConnectionDraft } from '#/features/connection/lib/types'
import { createApiKeyHeaders, resolveApiKeyAuth } from '#/shared/api/auth'
import type { ServerMode } from '#/shared/types/auth'

export function createConnectionHealthHeaders(
  connection: ConnectionDraft,
  credential: 'control' | 'data' = 'control',
  serverMode?: ServerMode,
): Record<string, string> {
  const headers: Record<string, string> = {}
  const effectiveMode =
    serverMode && serverMode !== 'checking' && serverMode !== 'offline'
      ? serverMode
      : connection.authMode
  const auth = resolveApiKeyAuth(
    connection.baseUrl,
    connection.serviceSelection,
    effectiveMode,
  )
  const apiKey =
    auth === 'bearer' || auth === 'basic'
      ? connection.apiKey
      : effectiveMode === 'trusted'
        ? connection.adminApiKey || connection.apiKey
        : credential === 'data'
          ? connection.apiKey
          : connection.adminApiKey || connection.apiKey
  if (!apiKey && effectiveMode !== 'dev') return headers
  if (apiKey) Object.assign(headers, createApiKeyHeaders(apiKey, auth))
  const skipIdentityHeaders = auth === 'bearer' || auth === 'basic'
  const assertedIdentity = !(
    effectiveMode === 'trusted' && credential === 'control'
  )
  if (!skipIdentityHeaders && assertedIdentity && connection.accountId) {
    headers['X-OpenViking-Account'] = connection.accountId
  }
  if (!skipIdentityHeaders && assertedIdentity && connection.userId) {
    headers['X-OpenViking-User'] = connection.userId
  }
  return headers
}
