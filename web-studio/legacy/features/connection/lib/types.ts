import type { ServiceSelection } from '#legacy/shared/lib/studio-service'
import type { ServerAuthMode } from '#legacy/shared/types/auth'

export type ConnectionRole = 'admin' | 'root' | 'unknown' | 'user'

export type ConnectionDraft = {
  userRevision?: string
  /** Last verified mode is an entry hint, never runtime authentication authority. */
  authMode?: ServerAuthMode
  serviceSelection?: ServiceSelection
  accountId: string
  adminApiKey: string
  apiKey: string
  baseUrl: string
  userId: string
}
