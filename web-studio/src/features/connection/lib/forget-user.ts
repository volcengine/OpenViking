import type {
  ConnectionProfile,
  ConnectionProfiles,
  SavedDataIdentity,
} from '#/features/connection/lib/profiles'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

type Service = Pick<ConnectionDraft, 'baseUrl' | 'serviceSelection'>

export function sameService(a: Service, b: Service) {
  const url = (s: Service) => s.baseUrl.trim().replace(/\/+$/, '')
  const provider = (s: Service) =>
    resolveConfiguredServiceProvider(s.baseUrl, s.serviceSelection)
  return url(a) === url(b) && provider(a) === provider(b)
}

// Trusted connections assert the user ID even without a data key.
function clearIdentity(connection: ConnectionDraft) {
  return { ...connection, apiKey: '', userId: '' }
}

export function forgetConnectionUser(
  connection: ConnectionDraft,
  service: Service,
  accountId: string,
  userId: string,
) {
  return connection.accountId === accountId &&
    connection.userId === userId &&
    sameService(connection, service)
    ? clearIdentity(connection)
    : connection
}

export function cleanConnectionSlot(
  raw: string | null,
  service: Service,
  accountId: string,
  userId: string,
): string {
  if (!raw) return '{}'
  try {
    const connection = JSON.parse(raw)
    if (typeof connection?.baseUrl !== 'string') return raw
    const next = forgetConnectionUser(connection, service, accountId, userId)
    return next === connection ? raw : JSON.stringify(next)
  } catch {
    return raw
  }
}

export function forgetUser(
  value: ConnectionProfiles,
  service: Service,
  accountId: string,
  userId: string,
): ConnectionProfiles {
  const matches = (identity: Pick<SavedDataIdentity, 'accountId' | 'userId'>) =>
    identity.accountId === accountId && identity.userId === userId
  // Identity history can span services. A workbench selection inherits its profile's service.
  const profiles = value.profiles.map((profile) => {
    const { connection, workbenchIdentity, identities } = profile
    const local = sameService(connection, service)
    const clearUser = local && matches(connection)
    const clearSelection =
      local && workbenchIdentity && matches(workbenchIdentity)
    const remaining = identities?.filter(
      (entry) => !matches(entry) || !sameService(entry, service),
    )
    if (
      !clearUser &&
      !clearSelection &&
      remaining?.length === identities?.length
    )
      return profile
    return {
      ...profile,
      ...(clearUser ? { connection: clearIdentity(connection) } : {}),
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
      if (connection.apiKey || connection.userId)
        result.add(key(connection, connection))
      if (workbenchIdentity) result.add(key(connection, workbenchIdentity))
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
        ? { connection: clearIdentity(connection) }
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
