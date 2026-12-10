import type { ConnectionDraft } from '#legacy/features/connection/lib/types'
import type { SessionHistorySource } from '#legacy/features/workbench/sessions/lib/api'
import { resolveConfiguredServiceProvider } from '#legacy/shared/lib/studio-service'

export function resolveSessionHistorySource(
  connection: ConnectionDraft,
): SessionHistorySource {
  return resolveConfiguredServiceProvider(
    connection.baseUrl,
    connection.serviceSelection,
  ) === 'volcengine'
    ? 'content'
    : 'api'
}
