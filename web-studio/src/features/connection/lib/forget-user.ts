import type * as Store from './credential-storage'
import type { WorkbenchIdentity as Identity } from './surface-context'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { createRandomUuid } from '#/shared/lib/browser-crypto'
import type {
  ConnectionProfile,
  ConnectionProfiles,
} from '#/features/connection/lib/profiles'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

type Service = Pick<ConnectionDraft, 'baseUrl' | 'serviceSelection'>

function serviceKey({ baseUrl, serviceSelection }: Service) {
  let url = baseUrl.trim()
  try {
    url = new URL(url).href
  } catch {
    // Older drafts may contain incomplete addresses.
  }
  return [
    resolveConfiguredServiceProvider(baseUrl, serviceSelection),
    url.replace(/\/+$/, ''),
  ]
}
function sameService(a: Service, b: Service) {
  const [provider, url] = serviceKey(a)
  const [other, address] = serviceKey(b)
  return provider === other && url === address
}

type Target = Service & Identity

// One independent version per deleted identity. No API keys or account names
// in the marker. Never evict a version while an old tab may still exist.
function marker(service: Service, id: Identity) {
  const scope = JSON.stringify([
    ...serviceKey(service),
    String(id.accountId).trim(),
    String(id.userId).trim(),
  ])
  return (
    'ov_deleted_user_' + bytesToHex(sha256(new TextEncoder().encode(scope)))
  )
}
const pending = new Map<string, string>()
function revisionOf(service: Service | undefined, id: Identity | undefined) {
  if (!id?.userId || !id.accountId || typeof service?.baseUrl !== 'string')
    return
  const key = marker(service, id)
  return pending.get(key) ?? readMarker(key)
}
function readMarker(key: string) {
  try {
    return localStorage.getItem(key) ?? undefined
  } catch {
    return undefined
  }
}
export function revokeUser(target: Target) {
  const key = marker(target, target)
  const previous = readMarker(key)
  const revision = createRandomUuid()
  pending.set(key, revision)
  return async () => {
    if (pending.get(key) !== revision) return
    // A retry must not overwrite a more recent deletion in another tab.
    if ((localStorage.getItem(key) ?? undefined) === previous)
      localStorage.setItem(key, revision)
    pending.delete(key)
  }
}

export function userRevision(connection: Target) {
  return revisionOf(connection, connection)
}

function stale(service: Service, id: Identity) {
  const revision = revisionOf(service, id)
  return !!revision && revision !== id.userRevision
}
// Account Admin setup can copy a User key into both credential fields.
// Require a matching key and service before clearing a separate Admin field.
function revokedAdmin(
  connection: ConnectionDraft,
  profiles: readonly ConnectionProfile[],
) {
  const key = connection.adminApiKey
  if (!key) return false
  const owns = (service: Service, id?: Identity) =>
    id?.apiKey === key && stale(service, id) && sameService(service, connection)
  return profiles.some((p) => {
    if (!validProfile(p)) return false
    const { connection: data, workbenchIdentity, identities } = p
    return (
      owns(data, data) ||
      owns(data, workbenchIdentity) ||
      (Array.isArray(identities) && identities.some((i) => owns(i, i)))
    )
  })
}

export function cleanConnection(
  connection: ConnectionDraft,
  profiles: readonly ConnectionProfile[] = [],
) {
  const clear = stale(connection, connection)
  const key = connection.adminApiKey
  const clearAdmin =
    (clear && key === connection.apiKey) || revokedAdmin(connection, profiles)
  if (!clear && !clearAdmin) return connection
  return {
    ...connection,
    ...(clear ? { userId: '', apiKey: '', userRevision: undefined } : {}),
    adminApiKey: clearAdmin ? '' : key,
  }
}
// Slot reads also see malformed or pre-upgrade JSON.
function validProfile(profile: Partial<ConnectionProfile> | null) {
  return typeof profile?.connection?.baseUrl === 'string'
}
export function cleanProfile(profile: ConnectionProfile) {
  if (!validProfile(profile)) return profile
  const { connection, workbenchIdentity, identities } = profile
  const cleaned = cleanConnection(connection, [profile])
  const reset = workbenchIdentity && stale(connection, workbenchIdentity)
  const remaining = Array.isArray(identities)
    ? identities.filter((i) => !stale(i, i))
    : identities
  if (
    cleaned === connection &&
    !reset &&
    remaining?.length === identities?.length
  )
    return profile
  return {
    ...profile,
    connection: cleaned,
    workbenchIdentity: reset ? undefined : workbenchIdentity,
    identities: remaining,
  }
}
function cleanProfiles(
  value: ConnectionProfiles,
  removed: ConnectionProfile[] = [],
) {
  const count = removed.length
  const profiles = value.profiles.map((profile) => {
    const next = cleanProfile(profile)
    // The ordered fallback write may need a peer's original Admin identity.
    if (next !== profile) removed.push(profile)
    return next
  })
  return removed.length === count ? value : { ...value, profiles }
}

// Apply to both serialized slots. Keep an unrelated newer fallback instead
// of replacing it with an empty connection from an older tab.
export function cleanSlot(
  raw: string,
  stored?: string | null,
  context?: ConnectionProfile[],
): string {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!value || typeof value !== 'object') return raw
  if (Array.isArray(value.profiles)) {
    const next = cleanProfiles(value, context)
    return next === value ? raw : JSON.stringify(next)
  }
  const next = cleanConnection(value, context)
  if (next === value) return raw
  if (stored && stored !== raw) return cleanSlot(stored)
  return JSON.stringify(next)
}

// Each Studio owns a storage instance. Retry local writes only, never DELETE.
type Slot = (typeof Store.CREDENTIAL_SLOTS)[number]
export function recoverSlot(
  store: {
    write: (slot: Slot, value: string, merge: Store.SlotMerger) => void
  },
  slot: Slot,
  raw: string,
) {
  const clean = cleanSlot(raw)
  if (clean !== raw)
    try {
      store.write(slot, clean, (latest) => cleanSlot(latest ?? clean))
    } catch {
      /* reported by storage */
    }
}

type StorageApi = Pick<
  typeof Store,
  'readCredentialStorage' | 'writeCredentialStorage' | 'flushCredentialStorage'
>
export function userCleanup(store: StorageApi) {
  return function forgetSavedUser(
    current: ConnectionProfiles,
    service: ConnectionDraft,
    accountId: string,
    userId: string,
    baseline?: { current: ConnectionProfiles },
    onFailure?: (retry: () => void) => void,
  ) {
    const commit = revokeUser({ ...service, accountId, userId })
    const known: ConnectionProfile[] = []
    const next = cleanProfiles(current, known)
    if (baseline) baseline.current = cleanProfiles(baseline.current)
    async function retry() {
      // Start both writes even when plaintext storage throws synchronously.
      const save = async (slot: Slot, fallback: string) => {
        const raw = store.readCredentialStorage(slot) ?? fallback
        const clean = (latest: string | null) =>
          cleanSlot(latest ?? raw, undefined, known)
        await store.writeCredentialStorage(slot, clean(raw), clean)
      }
      const results = await Promise.allSettled([
        commit(),
        save('ov_console_connection_profiles', JSON.stringify(next)),
        save('ov_console_connection', '{}'),
        store.flushCredentialStorage(),
      ])
      if (results.some((r) => r.status === 'rejected')) onFailure?.(retry)
    }
    void retry()
    return next
  }
}

function sameUser(a?: Identity, b?: Identity) {
  return (
    a?.accountId === b?.accountId &&
    a?.userId === b?.userId &&
    a?.apiKey === b?.apiKey &&
    a?.userRevision === b?.userRevision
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
  // Preserve the other tab's replacement user without discarding local metadata edits.
  const replaced =
    old && !sameDataConnection(old, stored.connection) && stale(next, next)
  const editData = edited && !replaced
  const dataChanged = editData && (!old || !sameDataConnection(old, next))
  const selectionChanged =
    !replaced &&
    (!local.workbenchIdentity || !stale(next, local.workbenchIdentity)) &&
    !sameUser(previous?.workbenchIdentity, local.workbenchIdentity)
  const data = dataChanged ? next : stored.connection
  const adminApiKey =
    edited &&
    next.adminApiKey !== old?.adminApiKey &&
    !revokedAdmin(next, [local])
      ? next.adminApiKey
      : stored.connection.adminApiKey
  const historyChanged =
    editData &&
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
    managementAccountId:
      dataChanged || local.managementAccountId !== previous?.managementAccountId
        ? local.managementAccountId
        : stored.managementAccountId,
  }
}
