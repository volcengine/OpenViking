import type * as Store from './credential-storage'
import type { WorkbenchIdentity as Identity } from './surface-context'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { createRandomUuid } from '#/shared/lib/browser-crypto'
import type {
  ConnectionProfile,
  ConnectionProfiles,
  SavedDataIdentity,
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

export type Deletion = { taskId?: string; previous?: string }
const prefix = 'ov_deleted_'
// Only failed writes need an in-memory copy. Retry against the original version.
const pending = new Map<string, { value: string; previous?: string }>()
function marker(service: Service, id: Identity | string) {
  const credential = typeof id === 'string'
  const scope = credential
    ? [id]
    : [String(id.accountId).trim(), String(id.userId).trim()]
  const data = JSON.stringify([...serviceKey(service), ...scope])
  return (
    prefix +
    (credential ? 'key_' : 'user_') +
    bytesToHex(sha256(new TextEncoder().encode(data)))
  )
}
function read(key: string) {
  try {
    return pending.get(key)?.value ?? localStorage.getItem(key) ?? undefined
  } catch {
    return pending.get(key)?.value
  }
}
function write(key: string, value: string, previous?: string) {
  try {
    if ((localStorage.getItem(key) ?? undefined) === previous)
      localStorage.setItem(key, value)
    pending.delete(key)
  } catch {
    pending.set(key, { value, previous })
  }
}
export function userRevision(connection: Target) {
  return read(marker(connection, connection))
}
// Repeated acknowledgements for one task must not invalidate a reissued key.
export function revokeUser(target: Target, event?: Deletion) {
  const key = marker(target, target)
  const previous = read(key)
  const revision = event?.taskId || createRandomUuid()
  if (event && (previous !== event.previous || previous === revision)) return
  write(key, revision, pending.has(key) ? pending.get(key)?.previous : previous)
}
export function stale(service: Service | undefined, id: Identity | undefined) {
  if (!id?.userId || !id.accountId || typeof service?.baseUrl !== 'string')
    return false
  const revision = read(marker(service, id))
  return !!revision && revision !== id.userRevision
}
// A deleted data key may also be used for management in another profile.
// Keep only a service-scoped digest so a later fallback write can recognize it.
function rememberKey(service: Service, id?: Identity) {
  if (!id?.apiKey || typeof id.apiKey !== 'string' || !stale(service, id))
    return
  const key = marker(service, id.apiKey)
  if (!read(key)) write(key, '1')
}
function revokedAdmin(c: ConnectionDraft) {
  return (
    !!c.adminApiKey &&
    typeof c.baseUrl === 'string' &&
    !!read(marker(c, c.adminApiKey))
  )
}
export function cleanConnection(connection: ConnectionDraft) {
  const clear = stale(connection, connection)
  const clearAdmin =
    (clear && connection.adminApiKey === connection.apiKey) ||
    revokedAdmin(connection)
  if (!clear && !clearAdmin) return connection
  return {
    ...connection,
    ...(clear ? { userId: '', apiKey: '', userRevision: undefined } : {}),
    adminApiKey: clearAdmin ? '' : connection.adminApiKey,
  }
}
// Slot reads also see malformed or pre-upgrade JSON.
function validProfile(profile: Partial<ConnectionProfile> | null) {
  return typeof profile?.connection?.baseUrl === 'string'
}
function indexProfile(p: ConnectionProfile) {
  if (!validProfile(p)) return
  rememberKey(p.connection, p.connection)
  rememberKey(p.connection, p.workbenchIdentity)
  if (Array.isArray(p.identities))
    for (const id of p.identities) rememberKey(id, id)
}
function filterProfile(profile: ConnectionProfile) {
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
export function cleanProfile(profile: ConnectionProfile) {
  indexProfile(profile)
  return filterProfile(profile)
}
export function cleanProfiles(value: ConnectionProfiles) {
  value.profiles.forEach(indexProfile)
  const profiles = value.profiles.map(filterProfile)
  return profiles.some((p, i) => p !== value.profiles[i])
    ? { ...value, profiles }
    : value
}
export function watchDeletions(refresh: () => void) {
  const listener = (e: StorageEvent) => {
    if (e.key?.startsWith(prefix)) refresh()
  }
  window.addEventListener('storage', listener)
  return () => window.removeEventListener('storage', listener)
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
  if (Array.isArray(value.profiles)) {
    const next = cleanProfiles(value)
    return next === value ? raw : JSON.stringify(next)
  }
  rememberKey(value, value)
  const next = cleanConnection(value)
  if (next === value) return raw
  if (stored && stored !== raw) return cleanSlot(stored)
  return JSON.stringify(next)
}

// Each Studio owns a storage instance. Retry local writes only, never DELETE.
type Slot = (typeof Store.CREDENTIAL_SLOTS)[number]
export function recoverSlots(
  store: {
    write: (slot: Slot, value: string, merge: Store.SlotMerger) => void
  },
  values: Map<Slot, string>,
) {
  // Either slot can contain the only evidence for an Admin key in the other.
  const fallback = values.get(slots[1])
  if (fallback) cleanSlot(fallback)
  for (const slot of slots) {
    const raw = values.get(slot)
    if (!raw) continue
    const clean = cleanSlot(raw)
    if (clean !== raw)
      try {
        store.write(slot, clean, (latest) => cleanSlot(latest ?? clean))
      } catch {
        /* storage reports errors */
      }
  }
}
const slots = [
  'ov_console_connection_profiles',
  'ov_console_connection',
] as const

type StorageApi = Pick<
  typeof Store,
  'readCredentialStorage' | 'writeCredentialStorage'
>
export function userCleanup(store: StorageApi) {
  return function forgetSavedUser(
    current: ConnectionProfiles,
    service: ConnectionDraft,
    accountId: string,
    userId: string,
    onFailure?: (retry: () => void) => void,
    event?: Deletion,
  ) {
    revokeUser({ ...service, accountId, userId }, event)
    // Reading the fallback indexes its revoked key before filtering the catalogue.
    try {
      store.readCredentialStorage(slots[1])
    } catch {
      /* save reports failures below */
    }
    const next = cleanProfiles(current)
    async function save() {
      const results = await Promise.allSettled(
        slots.map(async (slot) => {
          const raw =
            store.readCredentialStorage(slot) ??
            (slot === slots[0] ? JSON.stringify(next) : '{}')
          await store.writeCredentialStorage(slot, cleanSlot(raw), (latest) =>
            cleanSlot(latest ?? raw),
          )
        }),
      )
      if (pending.size || results.some((r) => r.status === 'rejected'))
        onFailure?.(() => {
          for (const [key, { value, previous }] of pending)
            write(key, value, previous)
          return save()
        })
    }
    void save()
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

function historyKey(i: SavedDataIdentity) {
  return JSON.stringify([
    ...serviceKey(i),
    i.accountId,
    i.userId,
    i.apiKey,
    i.userRevision,
  ])
}
// Only apply local additions and removals. A peer may have reissued the
// same user's key since this tab read its original history.
function mergeHistory(
  local: ConnectionProfile,
  stored: ConnectionProfile,
  previous?: ConnectionProfile,
) {
  const keys = (items: SavedDataIdentity[] = []) =>
    new Map(items.map((i) => [historyKey(i), i]))
  const before = keys(previous?.identities)
  const after = keys(local.identities)
  const result = keys(stored.identities)
  for (const k of before.keys()) if (!after.has(k)) result.delete(k)
  for (const [k, i] of after) if (!before.has(k)) result.set(k, i)
  return [...result.values()]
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
    edited && next.adminApiKey !== old?.adminApiKey && !revokedAdmin(next)
      ? next.adminApiKey
      : stored.connection.adminApiKey
  const historyChanged = editData && (local.identities || previous?.identities)
  return {
    ...stored,
    name: edited && previous?.name !== local.name ? local.name : stored.name,
    identities: historyChanged
      ? mergeHistory(local, stored, previous)
      : stored.identities,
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
