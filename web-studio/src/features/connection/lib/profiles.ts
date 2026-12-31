import type * as Credentials from './credential-storage'
import type { WorkbenchIdentity } from '#/features/connection/lib/surface-context'
import {
  readCredentialStorage,
  writeCredentialStorage,
} from '#/features/connection/lib/credential-storage'
import type { ConnectionDraft } from '#/features/connection/lib/types'
import { createRandomUuid } from '#/shared/lib/browser-crypto'
import {
  isHostedProvider,
  resolveConfiguredServiceProvider,
} from '#/shared/lib/studio-service'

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
    ['opensource', 'volcengine', 'byteplus'].includes(
      fields.serviceSelection as string,
    )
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
      entry.serviceSelection === 'volcengine' ||
      entry.serviceSelection === 'byteplus') &&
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
    serviceSelection: isHostedProvider(provider) ? provider : 'opensource',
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

// A name edit must preserve fields that the in-memory view normalizes away.
function profileDocument(raw: string | null) {
  try {
    const value = raw && JSON.parse(raw)
    if (Array.isArray(value?.profiles))
      return value as {
        activeId?: unknown
        profiles: unknown[]
        deletedIds?: unknown
      }
  } catch {
    // A damaged catalogue falls back to the initial connection.
  }
}

export function parseProfilesRecord(
  raw: string | null,
): ConnectionProfiles | null {
  const doc = profileDocument(raw)
  if (!doc) return null
  try {
    const { activeId, profiles, deletedIds } = doc
    const valid = profiles.filter(isConnectionProfile)
    const unique = valid
      .filter(
        (profile, index) =>
          valid.findIndex((p) => p.id === profile.id) === index,
      )
      .map(({ identities, ...saved }) => ({
        ...saved,
        connection: normalizeProfileConnection(saved.connection),
        ...(Array.isArray(identities)
          ? { identities: uniqueDataIdentities(identities) }
          : {}),
      }))
    const cleaned = cleanDeletedIds(deletedIds)
    return {
      activeId: typeof activeId === 'string' ? activeId : '',
      profiles: unique,
      ...(cleaned.length ? { deletedIds: cleaned } : {}),
    }
  } catch {
    return null
  }
}

export function editProfile(
  current: ConnectionProfiles,
  draft: ConnectionProfile,
  connection: ConnectionDraft,
) {
  const profiles = current.profiles.slice()
  const index = profiles.findIndex((p) => p.id === draft.id)
  const previous = index < 0 ? undefined : profiles[index].connection
  const keep =
    previous &&
    connectionProfileFingerprint(previous) ===
      connectionProfileFingerprint(draft.connection)
  const entry = { ...draft, name: draft.name.trim(), connection }
  if (!keep) {
    delete entry.workbenchIdentity
    delete entry.managementAccountId
  }
  if (index < 0) profiles.push(entry)
  else profiles[index] = entry
  const renameOnly =
    keep &&
    previous.baseUrl === connection.baseUrl &&
    previous.authMode === connection.authMode
  return { next: { ...current, profiles }, index, renameOnly }
}

// Persist only the name, then adopt just the committed record in this window.
export async function renameProfile(
  next: ConnectionProfiles,
  index: number,
  storage: Pick<
    typeof Credentials,
    | 'readCredentialStorage'
    | 'writeCredentialStorage'
    | 'flushCredentialStorage'
  >,
) {
  const { id, name } = next.profiles[index]
  const slot = PROFILES_STORAGE_KEY
  try {
    storage.writeCredentialStorage(
      slot,
      JSON.stringify(next),
      (stored, incoming) => {
        const latest = profileDocument(stored)
        if (!latest) return incoming
        const valid = latest.profiles.filter(isConnectionProfile)
        if (!valid.length && !cleanDeletedIds(latest.deletedIds).length)
          return incoming
        const saved = valid.find((p) => p.id === id)
        if (!saved) return stored!
        saved.name = name
        return JSON.stringify(latest)
      },
    )
    await storage.flushCredentialStorage()
    const latest = parseProfilesRecord(storage.readCredentialStorage(slot))
    if (!latest) return
    const saved = latest.profiles.find((p) => p.id === id)
    if (!saved)
      return id === next.activeId
        ? undefined
        : removeConnectionProfile(next, id)
    next.profiles[index] = saved
    return next
  } catch {
    // The editor awaits flush and reports write failures.
  }
}

export function readConnectionProfiles(
  fallback: ConnectionDraft,
): ConnectionProfiles {
  try {
    const parsed = parseProfilesRecord(
      readCredentialStorage(PROFILES_STORAGE_KEY),
    )
    if (parsed?.profiles.length) {
      return {
        ...parsed,
        activeId: parsed.profiles.some((p) => p.id === parsed.activeId)
          ? parsed.activeId
          : parsed.profiles[0].id,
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

export function persistConnectionProfiles(
  value: ConnectionProfiles,
  changedIds?: Iterable<string>,
): void {
  const edited = changedIds ? [...changedIds] : undefined
  try {
    writeCredentialStorage(
      PROFILES_STORAGE_KEY,
      JSON.stringify(value),
      (stored, incoming) => mergeConnectionProfiles(stored, incoming, edited),
    )
  } catch {
    // Match the existing connection persistence in restricted browsers.
  }
}

function profileContentKey(profile: ConnectionProfile): string {
  return JSON.stringify([
    profile.name,
    connectionProfileFingerprint(profile.connection),
    profile.identities ?? [],
  ])
}

/** Profiles this window edited or added relative to its previous snapshot. */
export function changedProfileIds(
  previous: ConnectionProfiles,
  next: ConnectionProfiles,
): string[] {
  const before = new Map(previous.profiles.map((p) => [p.id, p]))
  return next.profiles.flatMap((profile) => {
    const saved = before.get(profile.id)
    return !saved || profileContentKey(saved) !== profileContentKey(profile)
      ? [profile.id]
      : []
  })
}

/**
 * Merges a whole-slot profile save with what another window stored meanwhile:
 * edited profiles and activeId from this window win, untouched profiles keep
 * stored credentials (preserving this window's surface hints), and deletions
 * stay deleted unless mutual deletions would empty the catalogue.
 */
export function mergeConnectionProfiles(
  stored: string | null,
  incoming: string,
  changedIds?: Iterable<string>,
): string {
  const next = parseProfilesRecord(incoming)
  const current = next ? parseProfilesRecord(stored) : null
  if (!next || !current) return incoming
  const edited = changedIds ? new Set(changedIds) : null
  const deleted = new Set([
    ...(current.deletedIds ?? []),
    ...(next.deletedIds ?? []),
  ])
  const storedById = new Map(current.profiles.map((p) => [p.id, p]))
  const profiles: ConnectionProfile[] = []
  const ids = new Set<string>()
  const fingerprints = new Set<string>()
  const add = (profile: ConnectionProfile) => {
    const fingerprint = connectionProfileFingerprint(profile.connection)
    // Clearing rotated keys can give two existing profiles the same fingerprint.
    const keepById = !profile.connection.apiKey && storedById.has(profile.id)
    if (ids.has(profile.id) || (!keepById && fingerprints.has(fingerprint)))
      return
    profiles.push(profile)
    ids.add(profile.id)
    fingerprints.add(fingerprint)
  }
  for (const profile of next.profiles) {
    if (deleted.has(profile.id)) continue
    const storedProfile = storedById.get(profile.id)
    add(
      storedProfile && edited && !edited.has(profile.id)
        ? {
            ...storedProfile,
            ...(profile.workbenchIdentity
              ? { workbenchIdentity: profile.workbenchIdentity }
              : {}),
            ...(profile.managementAccountId
              ? { managementAccountId: profile.managementAccountId }
              : {}),
          }
        : profile,
    )
  }
  for (const profile of current.profiles)
    if (!deleted.has(profile.id)) add(profile)
  if (!profiles.length) {
    for (const profile of [...current.profiles, ...next.profiles]) {
      deleted.delete(profile.id)
      add(profile)
    }
  }
  const activeId =
    [next.activeId, current.activeId].find((id) => ids.has(id)) ??
    (profiles[0]?.id || next.activeId)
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
