import type { ServiceSelection } from '#legacy/shared/lib/studio-service'
import {
  isHostedProvider,
  resolveConfiguredServiceProvider,
} from '#legacy/shared/lib/studio-service'

export type ApiKeyAuth = 'header' | 'bearer'

export function resolveApiKeyAuth(
  baseUrl: string,
  selection: ServiceSelection = 'auto',
): ApiKeyAuth {
  return isHostedProvider(resolveConfiguredServiceProvider(baseUrl, selection))
    ? 'bearer'
    : 'header'
}

export function createApiKeyHeaders(
  apiKey: string,
  auth: ApiKeyAuth,
): Record<string, string> {
  if (!apiKey.trim()) return {}
  return auth === 'bearer'
    ? { Authorization: `Bearer ${apiKey.trim()}` }
    : { 'X-API-Key': apiKey.trim() }
}
