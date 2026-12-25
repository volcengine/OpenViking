import type {
  ConnectionProfiles,
  SavedDataIdentity,
} from '#/features/connection/lib/profiles'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

type Service = Pick<ConnectionDraft, 'baseUrl' | 'serviceSelection'>

export function forgetUser(
  value: ConnectionProfiles,
  service: Service,
  accountId: string,
  userId: string,
): ConnectionProfiles {
  const url = (s: Service) => s.baseUrl.trim().replace(/\/+$/, '')
  const provider = (s: Service) =>
    resolveConfiguredServiceProvider(s.baseUrl, s.serviceSelection)
  const sameService = (s: Service) =>
    url(s) === url(service) && provider(s) === provider(service)
  const matches = (identity: Pick<SavedDataIdentity, 'accountId' | 'userId'>) =>
    identity.accountId === accountId && identity.userId === userId
  // Identity history can span services. A workbench selection inherits its profile's service.
  const profiles = value.profiles.map((profile) => {
    const { connection, workbenchIdentity, identities } = profile
    const local = sameService(connection)
    const clearKey = local && matches(connection) && Boolean(connection.apiKey)
    const clearSelection =
      local && workbenchIdentity && matches(workbenchIdentity)
    const remaining = identities?.filter(
      (entry) => !matches(entry) || !sameService(entry),
    )
    if (
      !clearKey &&
      !clearSelection &&
      remaining?.length === identities?.length
    )
      return profile
    return {
      ...profile,
      ...(clearKey ? { connection: { ...connection, apiKey: '' } } : {}),
      ...(clearSelection ? { workbenchIdentity: undefined } : {}),
      ...(remaining ? { identities: remaining } : {}),
    }
  })
  return profiles.some((p, i) => p !== value.profiles[i])
    ? { ...value, profiles }
    : value
}
