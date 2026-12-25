import type {
  ConnectionProfile,
  ConnectionProfiles,
  SavedDataIdentity,
} from '#/features/connection/lib/profiles'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

type Service = Pick<ConnectionDraft, 'baseUrl' | 'serviceSelection'>

function serviceKey({ baseUrl, serviceSelection }: Service) {
  return [
    resolveConfiguredServiceProvider(baseUrl, serviceSelection),
    baseUrl.trim().replace(/\/+$/, ''),
  ]
}
function sameService(a: Service, b: Service) {
  const [provider, url] = serviceKey(a)
  const [other, address] = serviceKey(b)
  return provider === other && url === address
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

type Identity = Pick<SavedDataIdentity, 'accountId' | 'userId' | 'apiKey'>

function filterProfile(
  profile: ConnectionProfile,
  remove: (service: Service, identity: Identity) => boolean,
) {
  const { connection, workbenchIdentity, identities } = profile
  const clear = remove(connection, connection)
  const reset = workbenchIdentity && remove(connection, workbenchIdentity)
  const remaining = identities?.filter((entry) => !remove(entry, entry))
  if (!clear && !reset && remaining?.length === identities?.length)
    return profile
  return {
    ...profile,
    connection: clear ? clearIdentity(connection) : connection,
    workbenchIdentity: reset ? undefined : workbenchIdentity,
    identities: remaining,
  }
}

export function forgetUser(
  value: ConnectionProfiles,
  service: Service,
  accountId: string,
  userId: string,
) {
  const profiles = value.profiles.map((profile) =>
    filterProfile(
      profile,
      (source, id) =>
        id.accountId === accountId &&
        id.userId === userId &&
        sameService(source, service),
    ),
  )
  return profiles.some((p, i) => p !== value.profiles[i])
    ? { ...value, profiles }
    : value
}

// Compare scoped credentials, not user IDs. Keep this set in memory for
// one save so neither keys nor deletion metadata have to be persisted.
export function removedCredentials(
  before: Iterable<ConnectionProfile>,
  stored: ConnectionProfile[],
) {
  function key(service: Service, id: Identity) {
    return JSON.stringify([
      ...serviceKey(service),
      id.accountId,
      id.userId,
      id.apiKey,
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
  return (profile: ConnectionProfile) =>
    removed.size
      ? filterProfile(profile, (source, id) => removed.has(key(source, id)))
      : profile
}

function sameUser(a?: Identity, b?: Identity) {
  return (
    a?.accountId === b?.accountId &&
    a?.userId === b?.userId &&
    a?.apiKey === b?.apiKey
  )
}

export function sameDataConnection(a: ConnectionDraft, b: ConnectionDraft) {
  return sameService(a, b) && sameUser(a, b)
}

// Keep the stored credentials when only the name, Admin key or surface changed.
export function mergeProfile(
  local: ConnectionProfile,
  stored: ConnectionProfile,
  previous: ConnectionProfile | undefined,
  edited: boolean,
) {
  const old = previous?.connection
  const next = local.connection
  if (!sameService(next, stored.connection))
    return edited && (!old || !sameService(old, next)) ? local : stored
  const dataChanged = edited && (!old || !sameDataConnection(old, next))
  const selectionChanged = !sameUser(
    previous?.workbenchIdentity,
    local.workbenchIdentity,
  )
  const data = dataChanged ? next : stored.connection
  const adminApiKey =
    edited && next.adminApiKey !== old?.adminApiKey
      ? next.adminApiKey
      : stored.connection.adminApiKey
  const historyChanged =
    edited &&
    JSON.stringify(previous?.identities ?? []) !==
      JSON.stringify(local.identities ?? [])
  return {
    ...stored,
    name: edited && previous?.name !== local.name ? local.name : stored.name,
    identities: historyChanged ? local.identities : stored.identities,
    connection: { ...data, adminApiKey },
    workbenchIdentity:
      dataChanged || selectionChanged
        ? local.workbenchIdentity
        : stored.workbenchIdentity,
    managementAccountId: dataChanged
      ? local.managementAccountId
      : (local.managementAccountId ?? stored.managementAccountId),
  }
}
