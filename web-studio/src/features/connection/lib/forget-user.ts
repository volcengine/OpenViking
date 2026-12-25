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
export function cleanConnection(connection: ConnectionDraft) {
  return stale(connection, connection)
    ? { ...connection, userId: '', apiKey: '', userRevision: undefined }
    : connection
}
// Slot reads also see malformed or pre-upgrade JSON.
function validProfile(profile: Partial<ConnectionProfile> | null) {
  return typeof profile?.connection?.baseUrl === 'string'
}
export function cleanProfile(profile: ConnectionProfile) {
  if (!validProfile(profile)) return profile
  const { connection, workbenchIdentity, identities } = profile
  const cleaned = cleanConnection(connection)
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
function cleanProfiles(value: ConnectionProfiles) {
  const profiles = value.profiles.map(cleanProfile)
  return profiles.some((p, i) => p !== value.profiles[i])
    ? { ...value, profiles }
    : value
}

// Apply to both serialized slots. Keep an unrelated newer fallback instead
// of replacing it with an empty connection from an older tab.
export function cleanSlot(raw: string, stored?: string | null): string {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return raw
  }
  if (!value || typeof value !== 'object') return raw
  const profiles = Array.isArray(value.profiles)
  const next = profiles ? cleanProfiles(value) : cleanConnection(value)
  if (next === value) return raw
  if (!profiles && stored && stored !== raw) return cleanSlot(stored)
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
      store.write(slot, clean, latestSlot)
    } catch {
      /* reported by storage */
    }
}
function latestSlot(latest: string | null, incoming: string) {
  return cleanSlot(latest ?? incoming)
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
    const next = cleanProfiles(current)
    if (baseline) baseline.current = cleanProfiles(baseline.current)
    async function retry() {
      // Start both writes even when plaintext storage throws synchronously.
      const save = async (slot: Slot, fallback: string) => {
        const raw = store.readCredentialStorage(slot) ?? fallback
        await store.writeCredentialStorage(slot, cleanSlot(raw), latestSlot)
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
  if (stale(next, next) && old && !sameDataConnection(old, stored.connection))
    return stored
  if (!sameService(next, stored.connection))
    return edited && (!old || !sameService(old, next)) ? local : stored
  const dataChanged = edited && (!old || !sameDataConnection(old, next))
  const selectionChanged =
    (!local.workbenchIdentity || !stale(next, local.workbenchIdentity)) &&
    !sameUser(previous?.workbenchIdentity, local.workbenchIdentity)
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
