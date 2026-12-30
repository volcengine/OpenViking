import type { ConnectionDraft } from '#/features/connection/lib/types'
import type { SessionHistorySource } from '#/features/workbench/sessions/lib/api'
import {
  isHostedProvider,
  resolveConfiguredServiceProvider,
} from '#/shared/lib/studio-service'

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
