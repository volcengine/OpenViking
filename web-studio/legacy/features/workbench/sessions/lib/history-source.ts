import type { ConnectionDraft } from '#legacy/features/connection/lib/types'
import type { SessionHistorySource } from '#legacy/features/workbench/sessions/lib/api'
import {
  isHostedProvider,
  resolveConfiguredServiceProvider,
} from '#legacy/shared/lib/studio-service'

export function resolveSessionHistorySource(
  connection: ConnectionDraft,
): SessionHistorySource {
  return isHostedProvider(
    resolveConfiguredServiceProvider(
      connection.baseUrl,
      connection.serviceSelection,
    ),
  )
    ? 'content'
    : 'api'
}
