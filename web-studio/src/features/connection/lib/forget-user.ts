import type {
  ConnectionProfile,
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

// An edit may move a key from history into the active connection or vice versa.
// Compare all three locations by credential, so a newly issued key still works.
export function staleCredentialFilter(
  before: Iterable<ConnectionProfile>,
  stored: ConnectionProfile[],
) {
  type Identity = Pick<SavedDataIdentity, 'accountId' | 'userId' | 'apiKey'>
  function key(service: Service, identity: Identity) {
    return JSON.stringify([
      resolveConfiguredServiceProvider(
        service.baseUrl,
        service.serviceSelection,
      ),
      service.baseUrl.trim().replace(/\/+$/, ''),
      identity.accountId,
      identity.userId,
      identity.apiKey,
    ])
  }
  function keys(profiles: Iterable<ConnectionProfile>) {
    const result = new Set<string>()
    for (const { connection, workbenchIdentity, identities } of profiles) {
      if (connection.apiKey) result.add(key(connection, connection))
      if (workbenchIdentity?.apiKey)
        result.add(key(connection, workbenchIdentity))
      for (const entry of identities ?? []) result.add(key(entry, entry))
    }
    return result
  }
  const removed = keys(before)
  for (const id of keys(stored)) removed.delete(id)
  return (profile: ConnectionProfile): ConnectionProfile => {
    if (!removed.size) return profile
    const { connection, workbenchIdentity, identities } = profile
    return {
      ...profile,
      ...(removed.has(key(connection, connection))
        ? { connection: { ...connection, apiKey: '' } }
        : {}),
      ...(workbenchIdentity && removed.has(key(connection, workbenchIdentity))
        ? { workbenchIdentity: undefined }
        : {}),
      ...(identities
        ? {
            identities: identities.filter(
              (entry) => !removed.has(key(entry, entry)),
            ),
          }
        : {}),
    }
  }
}
