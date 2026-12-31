import type { ConnectionDraft } from '#legacy/features/connection/lib/types'
import { createApiKeyHeaders, resolveApiKeyAuth } from '#legacy/shared/api/auth'
import type { ServerMode } from '#legacy/shared/types/auth'

export function resolveConnectionHealthApiKey(
  connection: ConnectionDraft,
  credential: 'control' | 'data' = 'control',
  serverMode?: ServerMode,
): string {
  const effectiveMode =
    serverMode && serverMode !== 'checking' && serverMode !== 'offline'
      ? serverMode
      : connection.authMode
  const auth = resolveApiKeyAuth(
    connection.baseUrl,
    connection.serviceSelection,
  )
  return auth === 'bearer'
    ? connection.apiKey
    : effectiveMode === 'trusted'
      ? connection.adminApiKey || connection.apiKey
      : credential === 'data'
        ? connection.apiKey
        : connection.adminApiKey || connection.apiKey
}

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
  )
  const apiKey = resolveConnectionHealthApiKey(
    connection,
    credential,
    serverMode,
  )
  if (!apiKey && effectiveMode !== 'dev') return headers
  if (apiKey) Object.assign(headers, createApiKeyHeaders(apiKey, auth))
  const isHosted = auth === 'bearer'
  const assertedIdentity = !(
    effectiveMode === 'trusted' && credential === 'control'
  )
  if (!isHosted && assertedIdentity && connection.accountId) {
    headers['X-OpenViking-Account'] = connection.accountId
  }
  if (!isHosted && assertedIdentity && connection.userId) {
    headers['X-OpenViking-User'] = connection.userId
  }
  return headers
}
