import type { WorkbenchIdentity } from '#/features/connection/lib/surface-context'
import {
  readCredentialStorage,
  writeCredentialStorage,
} from '#/features/connection/lib/credential-storage'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { createRandomUuid } from '#/shared/lib/browser-crypto'
import { resolveConfiguredServiceProvider } from '#/shared/lib/studio-service'

export const PROFILES_STORAGE_KEY = 'ov_console_connection_profiles'

export type SavedDataIdentity = Pick<
  ConnectionDraft,
  'baseUrl' | 'serviceSelection' | 'accountId' | 'userId' | 'apiKey'
>

/** Serialized deletions are kept bounded; profile ids are uuid-sized. */
export const MAX_DELETED_PROFILE_IDS = 100

function isConnectionProfile(value: unknown): value is ConnectionProfile {
  if (!value || typeof value !== 'object') return false
  const { id, name, connection } = value as {
    id?: unknown
    name?: unknown
    connection?: unknown
  }
  if (
    typeof id !== 'string' ||
    !id ||
    typeof name !== 'string' ||
    !name.trim() ||
    !connection ||
    typeof connection !== 'object'
  )
    return false
  const fields = connection as Record<string, unknown>
  return (
    ['accountId', 'userId', 'apiKey', 'adminApiKey', 'baseUrl'].every(
      (key) => typeof fields[key] === 'string',
    ) &&
    ['opensource', 'volcengine'].includes(fields.serviceSelection as string)
  )
}

function cleanDeletedIds(value: unknown): Array<string> {
  if (!Array.isArray(value)) return []
  return value
    .filter((id): id is string => typeof id === 'string' && Boolean(id))
    .slice(-MAX_DELETED_PROFILE_IDS)
}

function isSavedDataIdentity(value: unknown): value is SavedDataIdentity {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return (
    (entry.serviceSelection === undefined ||
      entry.serviceSelection === 'auto' ||
      entry.serviceSelection === 'opensource' ||
      entry.serviceSelection === 'volcengine') &&
    typeof entry.baseUrl === 'string' &&
    isValidConnectionUrl(entry.baseUrl) &&
    ['baseUrl', 'accountId', 'userId', 'apiKey'].every(
      (key) => typeof entry[key] === 'string' && Boolean(entry[key].trim()),
    )
  )
}

function uniqueDataIdentities(values: readonly unknown[]): SavedDataIdentity[] {
  const seen = new Set<string>()
  return values.filter(isSavedDataIdentity).flatMap((entry) => {
    const provider = resolveConfiguredServiceProvider(
      entry.baseUrl,
      entry.serviceSelection,
    )
    if (provider === 'unknown') return []
    const normalized: SavedDataIdentity = {
      baseUrl: entry.baseUrl.trim(),
      serviceSelection: provider,
      accountId: entry.accountId.trim(),
      userId: entry.userId.trim(),
      apiKey: entry.apiKey.trim(),
    }
    const key = JSON.stringify([
      normalized.serviceSelection,
      normalized.baseUrl.replace(/\/+$/, ''),
      normalized.accountId,
      normalized.userId,
      normalized.apiKey,
    ])
    if (seen.has(key)) return []
    seen.add(key)
    return [normalized]
  })
}

/** Local credentials only; never discovers identities from a server directory. */
export function savedDataIdentities(
  profiles: readonly ConnectionProfile[],
  connection: ConnectionDraft,
): SavedDataIdentity[] {
  const provider = resolveConfiguredServiceProvider(
    connection.baseUrl,
    connection.serviceSelection,
  )
  const url = connection.baseUrl.trim().replace(/\/+$/, '')
  return uniqueDataIdentities([
    connection,
    ...profiles.flatMap((profile) => [
      profile.connection,
      ...(Array.isArray(profile.identities) ? profile.identities : []),
    ]),
  ]).filter(
    (identity) =>
      identity.baseUrl.replace(/\/+$/, '') === url &&
      identity.serviceSelection === provider,
  )
}

export type ConnectionProfile = {
  id: string
  name: string
  connection: ConnectionDraft
  identities?: SavedDataIdentity[]
  workbenchIdentity?: WorkbenchIdentity
  managementAccountId?: string
}
export type ConnectionProfiles = {
  activeId: string
  profiles: Array<ConnectionProfile>
  /** Ids deleted in a window, so a window opened earlier cannot save them back. */
  deletedIds?: Array<string>
}

/** Service navigation groups credentials without changing the saved profiles. */
export function groupProfilesByService(
  profiles: readonly ConnectionProfile[],
): ConnectionProfile[][] {
  const groups = new Map<string, ConnectionProfile[]>()
  for (const profile of profiles) {
    const connection = normalizeProfileConnection(profile.connection)
    const key = JSON.stringify([
      connection.serviceSelection,
      connection.baseUrl.trim().replace(/\/+$/, ''),
    ])
    const group = groups.get(key)
    if (group) group.push(profile)
    else groups.set(key, [profile])
  }
  return [...groups.values()]
}

export function isValidConnectionUrl(value: string): boolean {
  try {
    const url = new URL(value.trim())
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password
    )
  } catch {
    return false
  }
}

// Display and runtime must use the same provider, including official hosted URLs.
export function normalizeProfileConnection(
  connection: ConnectionDraft,
): ConnectionDraft {
  const provider = resolveConfiguredServiceProvider(
    connection.baseUrl,
    connection.serviceSelection,
  )
  return {
    ...connection,
    serviceSelection: provider === 'volcengine' ? 'volcengine' : 'opensource',
  }
}

export function connectionProfileFingerprint(
  connection: ConnectionDraft,
): string {
  const normalized = normalizeProfileConnection(connection)
  return JSON.stringify([
    normalized.serviceSelection,
    normalized.baseUrl.trim().replace(/\/+$/, ''),
    normalized.accountId,
    normalized.userId,
    normalized.apiKey,
    normalized.adminApiKey,
  ])
}

export function readConnectionProfiles(
  fallback: ConnectionDraft,
): ConnectionProfiles {
  try {
    const raw: unknown = JSON.parse(
      readCredentialStorage(PROFILES_STORAGE_KEY) || 'null',
    )
    if (
      raw &&
      typeof raw === 'object' &&
      'profiles' in raw &&
      'activeId' in raw &&
      Array.isArray(raw.profiles)
    ) {
      const profiles = raw.profiles.filter(isConnectionProfile)
      const unique = profiles
        .filter(
          (profile, index) =>
            profiles.findIndex((p) => p.id === profile.id) === index,
        )
        .map((profile) => {
          const { identities, ...saved } = profile
          return {
            ...saved,
            connection: normalizeProfileConnection(profile.connection),
            ...(Array.isArray(identities)
              ? { identities: uniqueDataIdentities(identities) }
              : {}),
          }
        })
      if (unique.length) {
        const deletedIds = 'deletedIds' in raw ? raw.deletedIds : undefined
        return {
          profiles: unique,
          activeId: unique.some((p) => p.id === raw.activeId)
            ? (raw.activeId as string)
            : unique[0].id,
          ...(Array.isArray(deletedIds) && deletedIds.length
            ? { deletedIds: cleanDeletedIds(deletedIds) }
            : {}),
        }
      }
    }
  } catch {
    // Restricted storage or an older malformed value must not lose the legacy connection.
  }
  return {
    activeId: 'default',
    profiles: [
      {
        id: 'default',
        name: 'Default',
        connection: normalizeProfileConnection(fallback),
      },
    ],
  }
}

/**
 * Profile edits that have not reached storage yet. Editing the active profile
 * triggers more than one save, and the later ones carry no edit of their own, so
 * a failed save keeps its ids here until a write actually lands. Otherwise a
 * retry would see no edits and write the stored record over the user's change.
 */
const unsavedProfileIds = new Set<string>()

export function persistConnectionProfiles(
  value: ConnectionProfiles,
  changedIds?: Iterable<string>,
): void {
  for (const id of changedIds ?? []) unsavedProfileIds.add(id)
  const present = new Set(value.profiles.map((profile) => profile.id))
  for (const id of [...unsavedProfileIds])
    if (!present.has(id)) unsavedProfileIds.delete(id)
  // The edits this write carries. A later save of the same action must keep
  // them if this one fails, and this write clears them only once it lands.
  const written = [...unsavedProfileIds]
  try {
    writeCredentialStorage(
      PROFILES_STORAGE_KEY,
      JSON.stringify(value),
      (stored, incoming) => mergeConnectionProfiles(stored, incoming, written),
      () => {
        for (const id of written) unsavedProfileIds.delete(id)
      },
    )
  } catch {
    // Match the existing connection persistence in restricted browsers.
  }
}

/** Only credential-relevant fields: surface or mode changes are not edits. */
function profileContentKey(profile: ConnectionProfile): string {
  return JSON.stringify([
    profile.name,
    connectionProfileFingerprint(profile.connection),
    (profile.identities ?? []).map((identity) => [
      identity.serviceSelection,
      identity.baseUrl.trim().replace(/\/+$/, ''),
      identity.accountId,
      identity.userId,
      identity.apiKey,
    ]),
  ])
}

/** Remembered surface state is this window's view and rides along a merge. */
function withRememberedSurface(
  stored: ConnectionProfile,
  incoming: ConnectionProfile,
): ConnectionProfile {
  return {
    ...stored,
    ...(incoming.workbenchIdentity
      ? { workbenchIdentity: incoming.workbenchIdentity }
      : {}),
    ...(incoming.managementAccountId
      ? { managementAccountId: incoming.managementAccountId }
      : {}),
  }
}

/**
 * The profiles this window actually edited or added, computed from the catalogue
 * it had in memory before the change. Saving is a whole-slot write, so without
 * this a window would report every profile it holds as its own edit.
 */
export function changedProfileIds(
  previous: ConnectionProfiles,
  next: ConnectionProfiles,
): string[] {
  const before = new Map(
    previous.profiles.map((profile) => [profile.id, profile]),
  )
  return next.profiles.flatMap((profile) => {
    const saved = before.get(profile.id)
    if (!saved) return [profile.id]
    return profileContentKey(saved) === profileContentKey(profile)
      ? []
      : [profile.id]
  })
}

function parseProfilesRecord(raw: string | null): ConnectionProfiles | null {
  if (!raw) return null
  try {
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object') return null
    const { activeId, profiles, deletedIds } = value as {
      activeId?: unknown
      profiles?: unknown
      deletedIds?: unknown
    }
    if (!Array.isArray(profiles)) return null
    const cleaned = cleanDeletedIds(deletedIds)
    return {
      activeId: typeof activeId === 'string' ? activeId : '',
      profiles: profiles.filter(isConnectionProfile),
      ...(cleaned.length ? { deletedIds: cleaned } : {}),
    }
  } catch {
    return null
  }
}

/**
 * The profile slot holds the whole catalogue, so a window that loaded it before
 * another window saved would replace that window's profile with its own stale
 * copy. Saving unions the newest stored record in: profiles this window edited
 * (its `changedIds`) and its active id win, every other id keeps the stored
 * record, unknown profiles are kept, and deleted ones stay deleted.
 */
export function mergeConnectionProfiles(
  stored: string | null,
  incoming: string,
  changedIds?: Iterable<string>,
): string {
  const next = parseProfilesRecord(incoming)
  if (!next) return incoming
  const current = parseProfilesRecord(stored)
  if (!current) return incoming
  // Without an edit list the whole incoming snapshot is this window's own save.
  const edited = changedIds ? new Set(changedIds) : null
  const deleted = new Set([
    ...(current.deletedIds ?? []),
    ...(next.deletedIds ?? []),
  ])
  const storedById = new Map(
    current.profiles.map((profile) => [profile.id, profile]),
  )
  const profiles: ConnectionProfile[] = []
  const ids = new Set<string>()
  const fingerprints = new Set<string>()
  const add = (profile: ConnectionProfile) => {
    const fingerprint = connectionProfileFingerprint(profile.connection)
    if (ids.has(profile.id) || fingerprints.has(fingerprint)) return
    profiles.push(profile)
    ids.add(profile.id)
    fingerprints.add(fingerprint)
  }
  for (const profile of next.profiles) {
    if (deleted.has(profile.id)) continue
    const storedProfile = storedById.get(profile.id)
    // An untouched profile keeps whatever another window saved for it, with the
    // surface state this window remembers for it.
    add(
      storedProfile && edited && !edited.has(profile.id)
        ? withRememberedSurface(storedProfile, profile)
        : profile,
    )
  }
  for (const profile of current.profiles)
    if (!deleted.has(profile.id)) add(profile)
  // Concurrent deletions in two windows must not erase the catalogue: when they
  // would, the deletions cancel out and both windows' profiles survive instead
  // of every saved account disappearing.
  if (!profiles.length) {
    for (const profile of [...current.profiles, ...next.profiles]) {
      deleted.delete(profile.id)
      add(profile)
    }
  }
  const activeId =
    [next.activeId, current.activeId].find((id) => ids.has(id)) ??
    (profiles.length ? profiles[0].id : next.activeId)
  return JSON.stringify({
    activeId,
    profiles,
    ...(deleted.size
      ? { deletedIds: [...deleted].slice(-MAX_DELETED_PROFILE_IDS) }
      : {}),
  })
}

/** Deletes a profile and records it, so an older window cannot resurrect it. */
export function removeConnectionProfile(
  value: ConnectionProfiles,
  id: string,
): ConnectionProfiles {
  if (id === value.activeId) return value
  return {
    ...value,
    profiles: value.profiles.filter((profile) => profile.id !== id),
    deletedIds: [...(value.deletedIds ?? []), id].slice(
      -MAX_DELETED_PROFILE_IDS,
    ),
  }
}

export function updateActiveProfile(
  value: ConnectionProfiles,
  connection: ConnectionDraft,
  rememberIdentity = false,
): ConnectionProfiles {
  return {
    ...value,
    profiles: value.profiles.map((profile) => {
      if (profile.id !== value.activeId) return profile
      const previous = profile.connection
      const history = Array.isArray(profile.identities)
        ? profile.identities
        : []
      const identities = uniqueDataIdentities(
        rememberIdentity ? [previous, ...history] : history,
      ).filter((identity) => {
        if (rememberIdentity || previous.apiKey === connection.apiKey)
          return true
        // Replacing/removing a configured key must not resurrect it from history.
        return (
          identity.baseUrl.replace(/\/+$/, '') !==
            previous.baseUrl.trim().replace(/\/+$/, '') ||
          identity.accountId !== previous.accountId ||
          identity.userId !== previous.userId
        )
      })
      return {
        ...profile,
        connection: normalizeProfileConnection(connection),
        ...(identities.length || profile.identities ? { identities } : {}),
      }
    }),
  }
}

// Explicit identity switches preserve the previous identity and its credentials.
// Ordinary configuration edits still update the selected profile in place.
export function activateIdentityProfile(
  value: ConnectionProfiles,
  connection: ConnectionDraft,
): ConnectionProfiles {
  const normalized = normalizeProfileConnection(connection)
  const fingerprint = connectionProfileFingerprint(normalized)
  const existing = value.profiles.find(
    (profile) =>
      connectionProfileFingerprint(profile.connection) === fingerprint,
  )
  if (existing) return { ...value, activeId: existing.id }
  const id = createRandomUuid()
  return {
    activeId: id,
    profiles: [
      ...value.profiles,
      {
        id,
        name: `${normalized.accountId}/${normalized.userId}`,
        connection: normalized,
      },
    ],
  }
}
